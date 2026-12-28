import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { connect, createServer, type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { afterEach, beforeEach, describe, it } from 'mocha'
import type { HelperContext } from '../helper/catalog.js'
import { proxmoxSnippetRemove, proxmoxSnippetWrite } from '../helper/proxmox.js'
import { createCertificate, publicKeyPin } from '../node/certificate.js'
import { FakeProxmox, type FakeProxmoxVm } from '../test/fakeProxmox.js'
import { CapacityError } from './capacity.js'
import {
  isProxmoxNode,
  linkedParent,
  ProxmoxApi,
  ProxmoxError,
  ProxmoxHost,
  withGuestAgent,
  zfsCacheLimitMb,
} from './proxmox.js'
import { EBTABLES_OFF, firewallOff, sumFor } from './proxmoxCatalog.js'
import { vncResponse } from './rfb.js'

const GIB = 1024 ** 3

/** Reads exactly `n` bytes from a stream. */
async function readN(stream: Duplex, n: number): Promise<Buffer> {
  let buffer = Buffer.alloc(0)
  return await new Promise<Buffer>((resolve, reject) => {
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length >= n) {
        stream.removeListener('data', onData)
        stream.pause()
        const rest = buffer.subarray(n)
        if (rest.length > 0) stream.unshift(rest)
        resolve(buffer.subarray(0, n))
      }
    }
    stream.on('data', onData)
    stream.once('error', reject)
    stream.resume()
  })
}

describe('Proxmox VM host', () => {
  let fake: FakeProxmox
  let dir: string
  let helperCalls: string[]
  let info: Parameters<FakeProxmox['nodeInfo']>[0]

  const host = (
    extra: Partial<ConstructorParameters<typeof ProxmoxHost>[0]> = {},
  ): ProxmoxHost =>
    new ProxmoxHost({
      dir: path.join(dir, 'vmhost'),
      helper: async (op, args): Promise<unknown> => {
        helperCalls.push(op)
        // The helper's own snippet operations, in a directory of the test's.
        const snippets = { paths: { snippets: path.join(dir, 'snippets') } }
        if (op === 'proxmox.snippet.write')
          return proxmoxSnippetWrite(args, snippets as HelperContext)
        if (op === 'proxmox.snippet.remove')
          return proxmoxSnippetRemove(args, snippets as HelperContext)
        return fake.nodeInfo(info)
      },
      api: (config) =>
        new ProxmoxApi(config, {
          base: fake.base,
          sleep: async () => undefined,
        }),
      resources: () => ({ cores: 12, memoryMb: 62 * 1024 }),
      zfsCacheMb: () => 6 * 1024,
      arch: 'x64',
      sleep: async () => undefined,
      ...extra,
    })

  /** Writes the token file Set up Proxmox leaves. */
  const setUp = (extra = {}): void => {
    writeFileSync(
      path.join(dir, 'vmhost', 'proxmox-token'),
      JSON.stringify(fake.config(extra)),
      { mode: 0o600 },
    )
  }

  beforeEach(async () => {
    fake = new FakeProxmox()
    await fake.start()
    dir = mkdtempSync(path.join(os.tmpdir(), 'proxmox-'))
    helperCalls = []
    info = {}
    // lanpve2's four VMs: 7 vCPUs and 20 GB, none of them Mason's.
    fake.add({
      vmid: 101,
      name: 'refmanager',
      status: 'running',
      cores: 2,
      memory: 8192,
      disk: 32 * GIB,
    })
    fake.add({
      vmid: 102,
      name: 'autobot',
      status: 'running',
      cores: 1,
      memory: 4096,
      disk: 32 * GIB,
    })
    fake.add({
      vmid: 103,
      name: 'relay',
      status: 'running',
      cores: 2,
      memory: 4096,
      disk: 32 * GIB,
    })
    fake.add({
      vmid: 107,
      name: 'edge-internal-tools',
      status: 'running',
      cores: 2,
      memory: 4096,
      disk: 40 * GIB,
    })
    fake.add({
      vmid: 9000,
      name: 'mason-ubuntu-2404',
      template: true,
      tags: 'mason',
      pool: 'mason',
      disk: 3.5 * GIB,
    })
  })

  afterEach(async () => {
    await fake.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it('U5.1 detects a node by pveversion and /etc/pve, not plain Debian', () => {
    assert.equal(
      isProxmoxNode((file) =>
        ['/usr/bin/pveversion', '/etc/pve'].includes(file),
      ),
      true,
    )
    assert.equal(
      isProxmoxNode((file) => file === '/etc/pve'),
      false,
    )
    assert.equal(
      isProxmoxNode(() => false),
      false,
    )
  })

  it('U5.2 reads the ZFS cache limit from arcstats, 0 without ZFS', () => {
    assert.equal(
      zfsCacheLimitMb(() => 'name type data\nc 4 1\nc_max 4 6726615040\n'),
      6415,
    )
    assert.equal(
      zfsCacheLimitMb(() => {
        throw new Error('ENOENT')
      }),
      0,
    )
    assert.equal(
      zfsCacheLimitMb(() => 'c_min 4 1\n'),
      0,
    )
  })

  it('U5.3 reports facts: cores, memory less Proxmox, the ZFS cache and the other VMs, storages, bridges and templates', async () => {
    host() // makes the directory
    const before = await host().facts()
    assert.equal(before.backend, 'proxmox')
    assert.equal(before.setUp, false)
    assert.equal(before.storage, null)
    setUp()
    const facts = await host().facts()
    assert.equal(facts.setUp, true)
    assert.equal(facts.node, 'lanpve2')
    assert.equal(facts.pveVersion, '8.4.0')
    assert.equal(facts.arch, 'x64')
    assert.equal(facts.cores, 12)
    assert.equal(facts.freeCores, 5)
    assert.equal(facts.maxCpus, 5)
    assert.equal(facts.zfsCacheGb, 6)
    // 62 − 4 (Proxmox) − 6 (ZFS cache) − 1 (Mason) − 0.25 × 5 (overhead) − 20 (the VMs) = 29.75
    assert.equal(facts.subscribableGb, 29)
    assert.equal(facts.freeMemoryGb, 29)
    assert.equal(facts.keptGb, 62 - 29)
    assert.equal(facts.storage, 'local-zfs')
    assert.equal(facts.freeDiskGb, 650)
    assert.deepEqual(facts.bridges, ['vmbr0'])
    assert.deepEqual(
      facts.storages.map((entry) => [entry.id, entry.images]),
      [
        ['local', false],
        ['local-zfs', true],
      ],
    )
    assert.deepEqual(facts.images, [
      {
        id: '9000',
        label: 'Ubuntu 24.04',
        os: 'linux',
        ref: 'mason-ubuntu-2404',
        minDiskGb: 4,
        pulled: true,
      },
    ])
    assert.deepEqual(facts.distros, [
      { distro: 'ubuntu-24.04', label: 'Ubuntu 24.04', made: true },
      { distro: 'debian-13', label: 'Debian 13', made: false },
    ])
    assert.equal(facts.vms.filter((vm) => !vm.mason).length, 4)
    assert.ok(helperCalls.every((op) => op === 'proxmox.ledger'))
    info = { user: false }
    assert.equal((await host().facts()).setUp, false)
  })

  it('U5.4 picks the roomiest storage for disks before setup', async () => {
    info = {
      storages: [
        {
          storage: 'small',
          type: 'zfspool',
          content: 'images',
          total: 100 * GIB,
          avail: 10 * GIB,
          active: true,
        },
        {
          storage: 'big',
          type: 'lvmthin',
          content: 'images,rootdir',
          total: 900 * GIB,
          avail: 800 * GIB,
          active: true,
        },
        {
          storage: 'off',
          type: 'dir',
          content: 'images',
          total: 900 * GIB,
          avail: 900 * GIB,
          active: false,
        },
      ],
    }
    const facts = await host().facts()
    assert.equal(facts.freeDiskGb, 800)
    assert.deepEqual(
      facts.storages.map((entry) => entry.id),
      ['small', 'big'],
    )
  })

  it('U5.5 creates a VM: clone, snippet, config, resize, start, with task polling and form encoding', async () => {
    host()
    setUp()
    const made = await host().create({
      name: 'mason-pool-abc-linux-1',
      image: '9000',
      cpus: 2,
      memoryGb: 2,
      diskGb: 20,
      userData: '#!/bin/bash\necho pair\n',
    })
    assert.deepEqual(made, {
      name: 'mason-pool-abc-linux-1',
      state: 'running',
      os: 'linux',
    })
    const steps = fake.calls.filter((call) => !call.startsWith('GET'))
    assert.deepEqual(
      steps.map((call) => call.split(' ').slice(0, 2).join(' ')),
      [
        'POST /nodes/lanpve2/qemu/9000/clone',
        'PUT /nodes/lanpve2/qemu/200/config',
        'PUT /nodes/lanpve2/qemu/200/resize',
        'PUT /nodes/lanpve2/qemu/200/firewall/options',
        'POST /nodes/lanpve2/qemu/200/status/start',
      ],
    )
    assert.ok(
      fake.calls.some((call) =>
        call.startsWith('GET /nodes/lanpve2/tasks/UPID'),
      ),
    )
    const body = (route: string): string =>
      fake.bodies.find((entry) => entry.path.endsWith(route))!.body
    assert.equal(
      body('/clone'),
      'newid=200&name=mason-pool-abc-linux-1&pool=mason&full=0',
    )
    assert.equal(
      body('/config'),
      'cores=2&sockets=1&memory=2048&net0=virtio%2Cbridge%3Dvmbr0&ipconfig0=ip%3Ddhcp&cicustom=user%3Dmason-snippets%3Asnippets%2Fmason-pool-abc-linux-1.yaml&tags=mason',
    )
    assert.equal(body('/resize'), 'disk=scsi0&size=20G')
    const vm = fake.vms.get(200)!
    assert.equal(vm.status, 'running')
    assert.equal(vm.pool, 'mason')
    assert.equal(vm.parent, 9000)
    assert.equal(
      vm.config.cicustom,
      'user=mason-snippets:snippets/mason-pool-abc-linux-1.yaml',
    )
    const snippetFile = path.join(
      dir,
      'snippets',
      'snippets',
      'mason-pool-abc-linux-1.yaml',
    )
    const snippet = readFileSync(snippetFile, 'utf8')
    // It holds the VM's secrets: only its writer and root read it. The
    // helper writes it in root's own directory; the worker keeps a copy.
    assert.equal(statSync(snippetFile).mode & 0o777, 0o600)
    assert(helperCalls.includes('proxmox.snippet.write'))
    const copy = path.join(dir, 'vmhost', 'mason-pool-abc-linux-1.user-data')
    assert.equal(readFileSync(copy, 'utf8'), snippet)
    assert.equal(statSync(copy).mode & 0o777, 0o600)
    assert.ok(snippet.startsWith('#!/bin/bash\n'))
    assert.ok(
      snippet.indexOf('qemu-guest-agent') < snippet.indexOf('echo pair'),
    )
    assert.equal(snippet.match(/^#!/gm)?.length, 1)
  })

  it('U5.6 keeps a template disk bigger than asked, and refuses what does not fit', async () => {
    host()
    setUp()
    fake.vms.get(9000)!.disk = 30 * GIB
    await host().create({
      name: 'mason-a',
      image: '9000',
      cpus: 5,
      memoryGb: 2,
      diskGb: 20,
      userData: 'x',
    })
    assert.ok(!fake.calls.some((call) => call.includes('/resize')))
    // The five free cores are taken: one more is refused before anything is cloned.
    info = undefined
    const calls = fake.calls.length
    await assert.rejects(
      host().create({
        name: 'mason-b',
        image: '9000',
        cpus: 1,
        memoryGb: 1,
        diskGb: 30,
        userData: 'x',
      }),
      (error: unknown) =>
        error instanceof CapacityError &&
        /1 vCPUs do not fit: 0 of 12 cores are free/.test(error.message),
    )
    assert.equal(
      fake.calls.slice(calls).filter((call) => call.includes('/clone')).length,
      0,
    )
  })

  it('U5.7 counts memory with the ZFS cache and the other VMs: exactly full is accepted, one GB over refused', async () => {
    host()
    setUp()
    await assert.rejects(
      host().create({
        name: 'mason-big',
        image: '9000',
        cpus: 1,
        memoryGb: 30,
        diskGb: 10,
        userData: 'x',
      }),
      /30 GB of memory does not fit: 29 GB is free/,
    )
    await host().create({
      name: 'mason-big',
      image: '9000',
      cpus: 1,
      memoryGb: 29,
      diskGb: 10,
      userData: 'x',
    })
    assert.equal(fake.vms.get(200)?.memory, 29 * 1024)
  })

  it('U5.8 maps a failed start: no memory or a hookscript refusal is capacity, and the clone and snippet go', async () => {
    host()
    setUp()
    fake.failNext.set('qmstart', 'start failed: not enough memory')
    await assert.rejects(
      host().create({
        name: 'mason-c',
        image: '9000',
        cpus: 1,
        memoryGb: 1,
        diskGb: 10,
        userData: 'x',
      }),
      (error: unknown) => error instanceof CapacityError,
    )
    assert.equal(fake.vms.get(200), undefined)
    assert.equal(
      existsSync(path.join(dir, 'snippets', 'snippets', 'mason-c.yaml')),
      false,
    )
    fake.failNext.set(
      'qmstart',
      'hookscript error for 201 on pre-start: refused',
    )
    await assert.rejects(
      host().create({
        name: 'mason-c',
        image: '9000',
        cpus: 1,
        memoryGb: 1,
        diskGb: 10,
        userData: 'x',
      }),
      (error: unknown) => error instanceof CapacityError,
    )
    fake.failNext.set('qmclone', 'clone failed: storage full')
    await assert.rejects(
      host().create({
        name: 'mason-c',
        image: '9000',
        cpus: 1,
        memoryGb: 1,
        diskGb: 10,
        userData: 'x',
      }),
      (error: unknown) =>
        error instanceof ProxmoxError &&
        !(error instanceof CapacityError) &&
        /storage full/.test(error.message),
    )
    fake.failNext.set('qmstart', 'start failed: QEMU exited with code 1')
    await assert.rejects(
      host().create({
        name: 'mason-c',
        image: '9000',
        cpus: 1,
        memoryGb: 1,
        diskGb: 10,
        userData: 'x',
      }),
      (error: unknown) =>
        error instanceof ProxmoxError && /QEMU exited/.test(error.message),
    )
  })

  it('U5.9 refuses a create without setup, user data, a known source, or with a taken name', async () => {
    host()
    await assert.rejects(
      host().create({
        name: 'mason-d',
        image: '9000',
        cpus: 1,
        memoryGb: 1,
        diskGb: 10,
        userData: 'x',
      }),
      /not set up for Mason yet/,
    )
    setUp()
    await assert.rejects(
      host().create({
        name: 'mason-d',
        image: '9000',
        cpus: 1,
        memoryGb: 1,
        diskGb: 10,
      }),
      /user data/,
    )
    await assert.rejects(
      host().create({
        name: 'Bad',
        image: '9000',
        cpus: 1,
        memoryGb: 1,
        diskGb: 10,
        userData: 'x',
      }),
      /not a Mason VM name/,
    )
    await assert.rejects(
      host().create({
        name: 'mason-d',
        cpus: 1,
        memoryGb: 1,
        diskGb: 10,
        userData: 'x',
      }),
      /template or a snapshot/,
    )
    await assert.rejects(
      host().create({
        name: 'mason-d',
        image: '101',
        cpus: 1,
        memoryGb: 1,
        diskGb: 10,
        userData: 'x',
      }),
      /not one of Mason's templates/,
    )
    await assert.rejects(
      host().create({
        name: 'mason-d',
        from: 'mason-nope',
        cpus: 1,
        memoryGb: 1,
        diskGb: 10,
        userData: 'x',
      }),
      /not a snapshot/,
    )
    await assert.rejects(host().pull('101'), /not one of Mason's templates/)
    await host().pull('9000')
    info = {
      vms: [
        ...fake.nodeInfo().vms,
        {
          vmid: 300,
          name: 'mason-d',
          status: 'stopped',
          template: false,
          cpus: 1,
          maxmem: 0,
          maxdisk: 0,
          tags: '',
        },
      ],
    }
    await assert.rejects(
      host().create({
        name: 'mason-d',
        image: '9000',
        cpus: 1,
        memoryGb: 1,
        diskGb: 10,
        userData: 'x',
      }),
      /already exists/,
    )
  })

  it('U5.10 gets, lists and stops VMs, with the address from the guest agent', async () => {
    host()
    setUp()
    await host().create({
      name: 'mason-pool-x-1',
      image: '9000',
      cpus: 1,
      memoryGb: 1,
      diskGb: 10,
      userData: 'x',
    })
    assert.deepEqual(await host().get('mason-pool-x-1'), {
      name: 'mason-pool-x-1',
      state: 'running',
      os: 'linux',
    })
    fake.vms.get(200)!.agent = true
    assert.deepEqual(await host().get('mason-pool-x-1'), {
      name: 'mason-pool-x-1',
      state: 'running',
      os: 'linux',
      ip: '192.168.100.200',
    })
    assert.deepEqual(await host().get('mason-pool-x-9'), {
      name: 'mason-pool-x-9',
      state: 'missing',
      os: 'linux',
    })
    assert.deepEqual(await host().list('mason-pool-x-'), [
      { name: 'mason-pool-x-1', state: 'running', os: 'linux' },
    ])
    assert.deepEqual(await host().list('mason-ubuntu'), [])
    await host().stop('mason-pool-x-1')
    await host().stop('mason-pool-x-1')
    assert.deepEqual(await host().get('mason-pool-x-1'), {
      name: 'mason-pool-x-1',
      state: 'stopped',
      os: 'linux',
    })
    await assert.rejects(host().stop('mason-other'), /did not make/)
    await assert.rejects(host().get('refmanager'), /not a Mason VM/)
  })

  it('U5.11 snapshots: shutdown → template, the next VM a linked clone; a superseded one waits for its clones', async () => {
    host()
    setUp()
    await host().create({
      name: 'mason-pool-x-1',
      image: '9000',
      cpus: 1,
      memoryGb: 1,
      diskGb: 10,
      userData: 'x',
    })
    const snap = await host().snapshot(
      'mason-pool-x-1',
      'mason-pool-x-2026-12-11t11-18-19-764z',
    )
    assert.deepEqual(snap, {
      name: 'mason-pool-x-2026-12-11t11-18-19-764z',
      diskGb: 10,
    })
    const template = fake.vms.get(200)!
    assert.equal(template.template, true)
    assert.equal(template.tags, 'mason;mason-snapshot')
    assert.equal(template.config.cicustom, undefined)
    assert.equal(
      existsSync(path.join(dir, 'snippets', 'snippets', 'mason-pool-x-1.yaml')),
      false,
    )
    assert.ok(
      fake.calls.some((call) =>
        call.startsWith(
          'POST /nodes/lanpve2/qemu/200/status/shutdown timeout=120 forceStop=1',
        ),
      ),
    )
    assert.equal(
      await host().hasSnapshot('mason-pool-x-2026-12-11t11-18-19-764z'),
      true,
    )
    assert.equal(await host().hasSnapshot('Not a name'), false)
    const listed = fake.calls.length
    assert.deepEqual(await host().snapshots('mason-pool-x-'), [
      {
        name: 'mason-pool-x-2026-12-11t11-18-19-764z',
        os: 'linux',
        diskGb: 10,
      },
    ])
    // The list alone: no template's config is read for it.
    assert.deepEqual(
      fake.calls.slice(listed).filter((call) => call.includes('/config')),
      [],
    )
    assert.deepEqual(await host().list('mason-pool-x-'), [])
    // The next machine is a linked clone of the snapshot.
    await host().create({
      name: 'mason-pool-x-3',
      from: 'mason-pool-x-2026-12-11t11-18-19-764z',
      cpus: 1,
      memoryGb: 1,
      diskGb: 10,
      userData: 'x',
    })
    assert.equal(fake.vms.get(201)!.parent, 200)
    assert.equal(fake.vms.get(201)!.tags, 'mason')
    // Deleting it while the clone runs marks it superseded instead.
    await host().deleteSnapshot('mason-pool-x-2026-12-11t11-18-19-764z')
    assert.equal(
      fake.vms.get(200)!.tags,
      'mason;mason-snapshot;mason-superseded',
    )
    assert.equal(fake.vms.get(200)!.name, 'mason-superseded-200')
    assert.equal(
      await host().hasSnapshot('mason-pool-x-2026-12-11t11-18-19-764z'),
      false,
    )
    assert.deepEqual(await host().snapshots('mason-'), [])
    // Once the clone is gone, the sweep in destroy deletes it.
    await host().destroy('mason-pool-x-3')
    assert.equal(fake.vms.get(201), undefined)
    assert.equal(fake.vms.get(200), undefined)
    await assert.rejects(
      host().deleteSnapshot('mason-pool-x-2026-12-11t11-18-19-764z'),
      /not a snapshot/,
    )
    await assert.rejects(
      host().snapshot('mason-pool-x-3', 'Bad'),
      /not a Mason snapshot name/,
    )
  })

  it('U5.32 a removed clone sweeps only its own superseded snapshot', async () => {
    host()
    setUp()
    const make = async (name: string, from?: string): Promise<number> => {
      const made = await host().create({
        name,
        ...(from == null ? { image: '9000' } : { from }),
        cpus: 1,
        memoryGb: 1,
        diskGb: 10,
        userData: 'x',
      })
      return [...fake.vms.values()].find((vm) => vm.name === made.name)!.vmid
    }
    // Two snapshots, each superseded while a clone still uses it.
    const superseded: number[] = []
    for (const pool of ['a', 'b']) {
      await make(`mason-pool-${pool}-1`)
      await host().snapshot(`mason-pool-${pool}-1`, `mason-pool-${pool}-s`)
      const clone = await make(`mason-pool-${pool}-2`, `mason-pool-${pool}-s`)
      superseded.push(fake.vms.get(clone)!.parent!)
      await host().deleteSnapshot(`mason-pool-${pool}-s`)
    }
    const [a, b] = superseded as [number, number]
    const before = fake.calls.length
    await host().destroy('mason-pool-a-2')
    const deletes = fake.calls
      .slice(before)
      .filter((call) => call.startsWith('DELETE'))
    assert.ok(deletes.some((call) => call.includes(`/qemu/${a} `)))
    assert.ok(!deletes.some((call) => call.includes(`/qemu/${b} `)))
    assert.equal(fake.vms.get(a), undefined)
    assert.equal(fake.vms.get(b)!.name, `mason-superseded-${b}`)
    // Its own last clone gone, the other goes too.
    await host().destroy('mason-pool-b-2')
    assert.equal(fake.vms.get(b), undefined)
  })

  it('H1.4 clones linked from a qcow2 template on a directory storage, and sweeps its superseded snapshot by the base file it names', async () => {
    fake.disks = 'dir'
    info = {
      storages: [
        {
          storage: 'local',
          type: 'dir',
          content: 'images,iso',
          total: 700 * GIB,
          avail: 680 * GIB,
          active: true,
        },
      ],
    }
    host()
    setUp({ storage: 'local' })
    const make = async (name: string, from?: string): Promise<number> => {
      const made = await host().create({
        name,
        ...(from == null ? { image: '9000' } : { from }),
        cpus: 1,
        memoryGb: 1,
        diskGb: 10,
        userData: 'x',
      })
      return [...fake.vms.values()].find((vm) => vm.name === made.name)!.vmid
    }
    const first = await make('mason-pool-q-1')
    assert.equal(fake.vms.get(first)!.parent, 9000)
    await host().snapshot('mason-pool-q-1', 'mason-pool-q-s')
    const clone = await make('mason-pool-q-2', 'mason-pool-q-s')
    const snapshot = fake.vms.get(clone)!.parent!
    const config = await new ProxmoxApi(fake.config({ storage: 'local' }), {
      base: fake.base,
      sleep: async (): Promise<void> => undefined,
    }).get<Record<string, unknown>>(`/nodes/${fake.node}/qemu/${clone}/config`)
    assert.match(
      String(config.scsi0),
      new RegExp(
        `^local:${snapshot}/base-${snapshot}-disk-0\\.qcow2/${clone}/vm-${clone}-disk-0\\.qcow2,`,
      ),
    )
    assert.equal(linkedParent(config), snapshot)
    // Superseded while its clone runs, the snapshot goes with that clone.
    await host().deleteSnapshot('mason-pool-q-s')
    assert.equal(fake.vms.get(snapshot)!.name, `mason-superseded-${snapshot}`)
    await host().destroy('mason-pool-q-2')
    assert.equal(fake.vms.get(clone), undefined)
    assert.equal(fake.vms.get(snapshot), undefined)
  })

  it('U5.26 copies a clone of a snapshot whole when it retires, so the snapshot before it can go at once', async () => {
    host()
    setUp()
    const make = async (name: string, from?: string): Promise<void> => {
      await host().create({
        name,
        ...(from == null ? { image: '9000' } : { from }),
        cpus: 1,
        memoryGb: 1,
        diskGb: 10,
        userData: 'x',
      })
    }
    assert.equal(
      linkedParent({
        ide2: 'local:cloudinit',
        scsi0:
          'local:109/base-109-disk-0.qcow2/110/vm-110-disk-0.qcow2,size=20G',
      }),
      109,
    )
    assert.equal(
      linkedParent({ scsi0: 'local-zfs:vm-110-disk-0,size=20G', name: 'x' }),
      undefined,
    )
    // From the distribution's template: turned into the snapshot in place.
    await make('mason-c-1')
    await host().snapshot('mason-c-1', 'mason-c-snap-a')
    assert.equal(fake.vms.get(200)!.name, 'mason-c-snap-a')
    assert.equal(fake.vms.get(200)!.parent, 9000)
    // From that snapshot: copied whole into a new template, the clone gone.
    await make('mason-c-2', 'mason-c-snap-a')
    assert.equal(fake.vms.get(201)!.parent, 200)
    await host().snapshot('mason-c-2', 'mason-c-snap-b')
    assert.equal(fake.vms.get(201), undefined)
    const copy = fake.vms.get(202)!
    assert.deepEqual(
      [copy.name, copy.template, copy.tags, copy.parent, copy.pool],
      ['mason-c-snap-b', true, 'mason;mason-snapshot', undefined, 'mason'],
    )
    assert.ok(
      fake.calls.some((call) =>
        call.startsWith(
          'POST /nodes/lanpve2/qemu/201/clone newid=202 name=mason-c-snap-b pool=mason full=1 storage=local-zfs',
        ),
      ),
    )
    assert.equal(
      existsSync(path.join(dir, 'snippets', 'snippets', 'mason-c-2.yaml')),
      false,
    )
    // No clone holds the first snapshot any more: deleting it deletes it.
    await host().deleteSnapshot('mason-c-snap-a')
    assert.equal(fake.vms.get(200), undefined)
    // A failed copy leaves no half-made template, and the VM to retire again.
    await make('mason-c-3', 'mason-c-snap-b')
    fake.failNext.set('qmclone', 'clone failed: out of space')
    await assert.rejects(
      host().snapshot('mason-c-3', 'mason-c-snap-c'),
      /out of space/,
    )
    assert.equal(fake.vms.get(204), undefined)
    assert.equal(fake.vms.get(203)!.name, 'mason-c-3')
    assert.equal(await host().hasSnapshot('mason-c-snap-c'), false)
  })

  it('U5.27 a test machine’s snapshot copies the VM whole and keeps it; start brings a stopped VM back if it fits', async () => {
    host()
    setUp()
    await host().create({
      name: 'mason-m0-tm-a',
      image: '9000',
      cpus: 2,
      memoryGb: 2,
      diskGb: 20,
      userData: '#!/bin/sh\necho tm-a\n',
    })
    await host().stop('mason-m0-tm-a')
    await host().snapshot('mason-m0-tm-a', 'mason-tm-m0-s1', { keep: true })
    const vm = fake.vms.get(200)!
    const copy = fake.vms.get(201)!
    assert.deepEqual(
      [vm.name, vm.template, vm.config.cicustom],
      [
        'mason-m0-tm-a',
        false,
        'user=mason-snippets:snippets/mason-m0-tm-a.yaml',
      ],
    )
    assert.deepEqual(
      [copy.name, copy.template, copy.tags, copy.parent, copy.config.cicustom],
      ['mason-tm-m0-s1', true, 'mason;mason-snapshot', undefined, undefined],
    )
    assert.ok(
      existsSync(path.join(dir, 'snippets', 'snippets', 'mason-m0-tm-a.yaml')),
    )
    // The VM is not shut down for it: the master stopped it first.
    assert.ok(!fake.calls.some((call) => call.includes('/200/status/shutdown')))
    // Started again: a running VM is left as it is.
    await host().start('mason-m0-tm-a')
    assert.equal(fake.vms.get(200)!.status, 'running')
    const starts = fake.calls.filter((call) =>
      call.includes('/200/status/start'),
    )
    await host().start('mason-m0-tm-a')
    assert.equal(
      fake.calls.filter((call) => call.includes('/200/status/start')).length,
      starts.length,
    )
    // One that no longer fits is refused: 5 of the 12 cores are Mason's.
    await host().stop('mason-m0-tm-a')
    await host().create({
      name: 'mason-m0-tm-b',
      image: '9000',
      cpus: 4,
      memoryGb: 1,
      diskGb: 10,
      userData: 'x',
    })
    await assert.rejects(host().start('mason-m0-tm-a'), CapacityError)
    // A snapshot is no VM of the host's.
    await assert.rejects(host().start('mason-tm-m0-s1'), /did not make/)
  })

  it('U5.33b a read counts a create that ended while it was out at its size, but not one that failed', async () => {
    let hold: Promise<void> | undefined
    let reads = 0
    const proxmox = host({
      helper: async (op, args): Promise<unknown> => {
        helperCalls.push(op)
        const snippets = { paths: { snippets: path.join(dir, 'snippets') } }
        if (op === 'proxmox.snippet.write')
          return proxmoxSnippetWrite(args, snippets as HelperContext)
        if (op === 'proxmox.snippet.remove')
          return proxmoxSnippetRemove(args, snippets as HelperContext)
        // The node as the read found it, answered once the hold ends.
        const answer = fake.nodeInfo(info)
        if (op === 'proxmox.ledger' && hold != null) {
          reads++
          await hold
        }
        return answer
      },
    })
    setUp()
    const until = async (check: () => boolean): Promise<void> => {
      for (let tries = 0; !check(); tries++) {
        if (tries > 500) throw new Error('Timed out')
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    }
    const create = (name: string): Promise<unknown> =>
      proxmox.create({
        name,
        image: '9000',
        cpus: 2,
        memoryGb: 3,
        diskGb: 10,
        userData: 'x',
      })
    for (const fails of [false, true]) {
      const name = fails ? 'mason-pool-r-2' : 'mason-pool-r-1'
      let releaseTasks!: () => void
      fake.holdTasks = new Promise((resolve) => (releaseTasks = resolve))
      if (fails) fake.failNext.set('qmclone', 'clone failed: storage full')
      const made = create(name).catch((error: unknown) => error)
      await until(
        () =>
          fake.calls.some((call) => call.includes('/clone')) &&
          fake.vms.size > 0 &&
          [...fake.vms.values()].some((vm) => vm.name === name),
      )
      // A read begins while the copy runs, and the create ends before it
      // answers.
      let releaseRead!: () => void
      hold = new Promise((resolve) => (releaseRead = resolve))
      const before = reads
      const reading = proxmox.ledger()
      await until(() => reads > before)
      releaseTasks()
      fake.holdTasks = undefined
      const result = await made
      assert.equal(result instanceof Error, fails)
      releaseRead()
      hold = undefined
      const vm = (await reading).find((entry) => entry.name === name)
      assert.deepEqual(
        [vm?.cpus ?? 0, vm?.memoryMb ?? 0],
        fails ? [0, 0] : [2, 3072],
        fails ? 'a failed create counts' : 'a create that ended uncounted',
      )
    }
  })

  it('U5.33 holds the lock only to start a clone: creates overlap, each counted at its size until it runs', async () => {
    const proxmox = host()
    setUp()
    let release!: () => void
    fake.holdTasks = new Promise((resolve) => (release = resolve))
    const clones = (): number =>
      fake.calls.filter((call) => /^POST \S+\/qemu\/9000\/clone/.test(call))
        .length
    const until = async (check: () => boolean): Promise<void> => {
      for (let tries = 0; !check(); tries++) {
        if (tries > 500) throw new Error('Timed out')
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    }
    const create = (name: string): Promise<unknown> =>
      proxmox.create({
        name,
        image: '9000',
        cpus: 2,
        memoryGb: 3,
        diskGb: 10,
        userData: 'x',
      })
    const first = create('mason-pool-x-1')
    await until(() => clones() === 1)
    // The first copy is still running: the second starts its own.
    const second = create('mason-pool-x-2')
    await until(() => clones() === 2)
    const starting = (await proxmox.ledger()).filter((vm) =>
      vm.name.startsWith('mason-pool-x-'),
    )
    assert.deepEqual(
      starting.map((vm) => [vm.name, vm.cpus, vm.memoryMb, vm.running]),
      [
        ['mason-pool-x-1', 2, 3072, true],
        ['mason-pool-x-2', 2, 3072, true],
      ],
    )
    // A name still starting is taken.
    await assert.rejects(create('mason-pool-x-1'), /already exists/)
    release()
    await Promise.all([first, second])
    assert.deepEqual(
      (await proxmox.ledger())
        .filter((vm) => vm.name.startsWith('mason-pool-x-'))
        .map((vm) => [vm.name, vm.running]),
      [
        ['mason-pool-x-1', true],
        ['mason-pool-x-2', true],
      ],
    )
  })

  it('U5.30 checks a create or start under the lock against the VMs and storages alone, and falls back on an older helper', async () => {
    host()
    setUp()
    helperCalls.length = 0
    const shape = {
      image: '9000',
      cpus: 1,
      memoryGb: 1,
      diskGb: 10,
      userData: 'x',
    }
    await host().create({ name: 'mason-m0-fit-a', ...shape })
    assert.ok(helperCalls.includes('proxmox.capacity'))
    await host().stop('mason-m0-fit-a')
    helperCalls.length = 0
    await host().start('mason-m0-fit-a')
    assert.deepEqual(helperCalls, ['proxmox.capacity'])
    // A helper from before the narrow read answers with the whole ledger.
    const older = host({
      helper: async (op): Promise<unknown> => {
        helperCalls.push(op)
        if (op === 'proxmox.capacity')
          throw new Error(`${op} is not a helper operation`)
        return fake.nodeInfo(info)
      },
    })
    helperCalls.length = 0
    await older.create({ name: 'mason-m0-fit-b', ...shape })
    assert.deepEqual(
      helperCalls.filter((op) => op.startsWith('proxmox.capacity')).length,
      1,
    )
    assert.ok(helperCalls.includes('proxmox.ledger'))
    assert.ok(fake.calls.some((call) => call.includes('/status/start')))
  })

  it('U5.31 asks again for an ID another caller took, and never removes that caller’s VM', async () => {
    host()
    setUp()
    const shape = {
      image: '9000',
      cpus: 1,
      memoryGb: 1,
      diskGb: 10,
      userData: 'x',
    }
    await host().create({ name: 'mason-m0-id-a', ...shape })
    const first = [...fake.vms.values()].find(
      (vm) => vm.name === 'mason-m0-id-a',
    )!
    // Proxmox answers the ID it just gave mason-m0-id-a, as it does for two
    // callers that ask together: the clone is refused, and asked again.
    fake.takenIds.push(first.vmid)
    await host().create({ name: 'mason-m0-id-b', ...shape })
    assert.equal(fake.vms.get(first.vmid)?.name, 'mason-m0-id-a')
    assert.ok([...fake.vms.values()].some((vm) => vm.name === 'mason-m0-id-b'))
    // A test machine's snapshot copy too.
    await host().stop('mason-m0-id-b')
    fake.takenIds.push(first.vmid)
    await host().snapshot('mason-m0-id-b', 'mason-tm-m0-id', { keep: true })
    assert.equal(fake.vms.get(first.vmid)?.name, 'mason-m0-id-a')
    assert.ok([...fake.vms.values()].some((vm) => vm.name === 'mason-tm-m0-id'))
  })

  /** Another node's VM takes the clone's ID while its task runs. */
  const takenByAnother = (vmid: number): string => {
    fake.vms.delete(vmid)
    fake.add({ vmid, name: `theirs-${vmid}`, status: 'running' })
    return `VM ${vmid} already exists on node 'pve3'`
  }
  /** The clone's task ends on the storage's lock, its VM half made. */
  const lockTimeout = (): string =>
    "clone failed: cfs-lock 'storage-local-zfs' error: got lock request timeout"
  const clones = (): string[] =>
    fake.calls.filter((call) => /^POST \S+\/clone /.test(call))
  const cloneShape = {
    image: '9000',
    cpus: 1,
    memoryGb: 1,
    diskGb: 10,
    userData: 'x',
  }

  it('U22 makes a clone again under a new ID when its task finds the ID taken, and leaves the other VM alone', async () => {
    const waits: number[] = []
    const proxmox = host({
      sleep: async (ms): Promise<void> => {
        waits.push(ms)
      },
    })
    setUp()
    fake.cloneTasks = [takenByAnother]
    await proxmox.create({ name: 'mason-m0-taken', ...cloneShape })
    const theirs = [...fake.vms.values()].find((vm) =>
      vm.name.startsWith('theirs-'),
    )!
    const mine = [...fake.vms.values()].filter(
      (vm) => vm.name === 'mason-m0-taken',
    )
    assert.equal(theirs.status, 'running')
    assert.deepEqual(
      mine.map((vm) => [vm.status, vm.memory]),
      [['running', 1024]],
    )
    assert.notEqual(mine[0]!.vmid, theirs.vmid)
    assert.equal(clones().length, 2)
    assert.ok(waits.some((ms) => ms >= 1000 && ms <= 5000))
    assert.equal(
      fake.calls.some((call) =>
        call.startsWith(`DELETE /nodes/${fake.node}/qemu/${theirs.vmid}`),
      ),
      false,
    )
  })

  it('U22 makes a clone that lost a storage lock again once its leftover is gone, for a create, a restore and a snapshot’s copy', async () => {
    const proxmox = host()
    setUp()
    const named = (name: string): string[] =>
      [...fake.vms.values()]
        .filter((vm) => vm.name === name)
        .map((vm) => vm.status)
    fake.cloneTasks = [lockTimeout]
    await proxmox.create({ name: 'mason-tm-lock', ...cloneShape })
    assert.deepEqual(named('mason-tm-lock'), ['running'])
    await proxmox.stop('mason-tm-lock')
    fake.cloneTasks = [lockTimeout, takenByAnother]
    await proxmox.snapshot('mason-tm-lock', 'mason-tm-lock-s1', { keep: true })
    assert.equal(named('mason-tm-lock-s1').length, 1)
    fake.cloneTasks = [lockTimeout]
    await proxmox.restore('mason-tm-lock', 'mason-tm-lock-s1')
    assert.deepEqual(named('mason-tm-lock'), ['running'])
    assert.equal(fake.vms.size, 8)
  })

  it('U22 gives up after four attempts, requests and tasks together, and at once on any other failure', async () => {
    const proxmox = host()
    setUp()
    fake.cloneTasks = [lockTimeout, lockTimeout, lockTimeout, lockTimeout]
    fake.takenIds = [9000]
    await assert.rejects(
      proxmox.create({ name: 'mason-m0-four', ...cloneShape }),
      /got lock request timeout/,
    )
    assert.equal(clones().length, 4)
    fake.cloneTasks = [(): string => 'zfs error: out of space']
    await assert.rejects(
      proxmox.create({ name: 'mason-m0-other', ...cloneShape }),
      /out of space/,
    )
    assert.equal(clones().length, 5)
    assert.equal(
      [...fake.vms.values()].some((vm) => vm.name.startsWith('mason-m0-')),
      false,
    )
    assert.deepEqual(
      (await proxmox.ledger()).filter((vm) => vm.name.startsWith('mason-m0-')),
      [],
    )
  })

  it('U22 keeps a clone’s leftover it cannot remove as the only VM of its name, and makes no other', async () => {
    const proxmox = host()
    setUp()
    fake.cloneTasks = [
      (): string => {
        fake.refuseNext.set('DELETE ', 'busy')
        return lockTimeout()
      },
    ]
    await assert.rejects(
      proxmox.create({ name: 'mason-m0-stuck', ...cloneShape }),
      /got lock request timeout/,
    )
    assert.equal(clones().length, 1)
  })

  it('U22 counts a clone between its attempts at its size, off the lock, and answers it as there', async () => {
    let wake!: () => void
    const waiting = new Promise<void>((resolve) => (wake = resolve))
    let asleep!: () => void
    const slept = new Promise<void>((resolve) => (asleep = resolve))
    const proxmox = host({
      sleep: async (): Promise<void> => {
        asleep()
        await waiting
      },
    })
    setUp()
    fake.cloneTasks = [lockTimeout]
    const made = proxmox.create({
      name: 'mason-m0-between',
      ...cloneShape,
      cpus: 3,
    })
    await slept
    assert.equal(
      (await proxmox.ledger()).find((vm) => vm.name === 'mason-m0-between')
        ?.cpus,
      3,
    )
    assert.equal((await proxmox.get('mason-m0-between')).state, 'stopped')
    // Another create takes the lock meanwhile.
    await proxmox.create({ name: 'mason-m0-beside', ...cloneShape })
    wake()
    await made
    assert.equal((await proxmox.get('mason-m0-between')).state, 'running')
  })

  it('U22 a clone destroyed while its lost attempt’s VM is still there is not made again', async () => {
    let destroyed: Promise<boolean> | undefined
    const proxmox = host({
      sleep: async (): Promise<void> => {
        await destroyed
      },
    })
    setUp()
    fake.cloneTasks = [
      (): string => {
        // Destroy finds this attempt's VM, which the create then removes.
        destroyed = proxmox.destroy('mason-m0-unwanted').catch(() => false)
        return lockTimeout()
      },
    ]
    await assert.rejects(
      proxmox.create({ name: 'mason-m0-unwanted', ...cloneShape }),
      /got lock request timeout/,
    )
    assert.equal(clones().length, 1)
    assert.equal(
      [...fake.vms.values()].some((vm) => vm.name === 'mason-m0-unwanted'),
      false,
    )
  })

  it('U22 a clone destroyed as its next attempt starts, or while that attempt’s task runs, leaves no VM', async () => {
    const left = (name: string): boolean =>
      [...fake.vms.values()].some((vm) => vm.name === name)
    // The destroy is still looking for the VM as the wait between two ends.
    let destroyed: Promise<boolean> | undefined
    const between = host({
      sleep: async (): Promise<void> => {
        destroyed = between.destroy('mason-m0-between')
      },
    })
    setUp()
    fake.cloneTasks = [lockTimeout]
    await assert.rejects(
      between.create({ name: 'mason-m0-between', ...cloneShape }),
      /got lock request timeout/,
    )
    await destroyed
    assert.equal(left('mason-m0-between'), false)
    assert.equal(clones().length, 1)
    // The destroy comes while the clone's task runs, its VM not listed yet.
    const during = host()
    const find = during as unknown as {
      find: (name: string) => Promise<unknown>
    }
    const real = find.find.bind(during)
    fake.cloneTasks = [
      (): undefined => {
        find.find = async (): Promise<unknown> => undefined
        destroyed = during.destroy('mason-m0-during')
        find.find = real
        return undefined
      },
    ]
    await assert.rejects(
      during.create({ name: 'mason-m0-during', ...cloneShape }),
      /mason-m0-during was destroyed while it was made/,
    )
    await destroyed
    assert.equal(left('mason-m0-during'), false)
  })

  it('U22 a restore between its attempts keeps its VM aside, and a destroy then ends it', async () => {
    let wake!: () => void
    let asleep!: () => void
    let slept = new Promise<void>((resolve) => (asleep = resolve))
    let waiting = new Promise<void>((resolve) => (wake = resolve))
    const proxmox = host({
      sleep: async (): Promise<void> => {
        asleep()
        await waiting
      },
    })
    setUp()
    await proxmox.create({ name: 'mason-tm-back', ...cloneShape })
    await proxmox.stop('mason-tm-back')
    await proxmox.snapshot('mason-tm-back', 'mason-tm-back-s1', { keep: true })
    fake.cloneTasks = [lockTimeout]
    const restored = proxmox.restore('mason-tm-back', 'mason-tm-back-s1')
    await slept
    assert.equal((await proxmox.get('mason-tm-back')).state, 'stopped')
    assert.equal(
      [...fake.vms.values()].some((vm) => vm.name === 'mason-tm-back'),
      false,
    )
    wake()
    await restored
    assert.equal((await proxmox.get('mason-tm-back')).state, 'running')

    slept = new Promise((resolve) => (asleep = resolve))
    waiting = new Promise((resolve) => (wake = resolve))
    fake.cloneTasks = [lockTimeout]
    const again = proxmox.restore('mason-tm-back', 'mason-tm-back-s1')
    const failed = assert.rejects(again, /got lock request timeout/)
    await slept
    await proxmox.destroy('mason-tm-back')
    wake()
    await failed
    assert.deepEqual(
      [...fake.vms.values()]
        .map((vm) => vm.name)
        .filter((name) => name.startsWith('mason-tm-back')),
      ['mason-tm-back-s1'],
    )
  })

  it('U22 a restore whose wait ends while a destroy is under way leaves no VM', async () => {
    let wake!: () => void
    let asleep!: () => void
    const slept = new Promise<void>((resolve) => (asleep = resolve))
    const waiting = new Promise<void>((resolve) => (wake = resolve))
    /** The restore, once a destroy is under way. */
    const during: { destroy?: Promise<unknown> } = {}
    const proxmox = host({
      sleep: async (): Promise<void> => {
        asleep()
        await waiting
      },
      helper: async (op, args): Promise<unknown> => {
        const snippets = { paths: { snippets: path.join(dir, 'snippets') } }
        if (op === 'proxmox.snippet.write')
          return proxmoxSnippetWrite(args, snippets as HelperContext)
        // The restore ends between the destroy's look for the VM and its
        // look for the one set aside.
        if (op === 'proxmox.snippet.remove') {
          if (during.destroy != null) {
            wake()
            await during.destroy
          }
          return proxmoxSnippetRemove(args, snippets as HelperContext)
        }
        return fake.nodeInfo(info)
      },
    })
    setUp()
    await proxmox.create({ name: 'mason-tm-both', ...cloneShape })
    await proxmox.stop('mason-tm-both')
    await proxmox.snapshot('mason-tm-both', 'mason-tm-both-s1', { keep: true })
    fake.cloneTasks = [lockTimeout]
    const ended = assert.rejects(
      proxmox.restore('mason-tm-both', 'mason-tm-both-s1'),
      /got lock request timeout/,
    )
    await slept
    during.destroy = ended
    await proxmox.destroy('mason-tm-both')
    assert.deepEqual(
      [...fake.vms.values()]
        .map((vm) => vm.name)
        .filter((name) => name.startsWith('mason-tm-both')),
      ['mason-tm-both-s1'],
    )
  })

  it('U5.28 restores a VM from its snapshot under its own name, size and user data', async () => {
    host()
    setUp()
    await host().create({
      name: 'mason-m0-tm-a',
      image: '9000',
      cpus: 2,
      memoryGb: 3,
      diskGb: 30,
      userData: '#!/bin/sh\necho tm-a\n',
    })
    const snippet = path.join(dir, 'snippets', 'snippets', 'mason-m0-tm-a.yaml')
    const userData = readFileSync(snippet, 'utf8')
    await host().stop('mason-m0-tm-a')
    await host().snapshot('mason-m0-tm-a', 'mason-tm-m0-s1', { keep: true })
    // While it is stopped another VM takes the node's last cores: it is
    // not restored, and is left as it was.
    await host().create({
      name: 'mason-m0-tm-b',
      image: '9000',
      cpus: 5,
      memoryGb: 1,
      diskGb: 10,
      userData: '#!/bin/sh\n',
    })
    await assert.rejects(
      host().restore('mason-m0-tm-a', 'mason-tm-m0-s1'),
      CapacityError,
    )
    assert.equal(
      [...fake.vms.values()].find((entry) => entry.name === 'mason-m0-tm-a')
        ?.status,
      'stopped',
    )
    await host().destroy('mason-m0-tm-b')
    await host().start('mason-m0-tm-a')
    const restored = await host().restore('mason-m0-tm-a', 'mason-tm-m0-s1')
    assert.deepEqual(restored, {
      name: 'mason-m0-tm-a',
      state: 'running',
      os: 'linux',
    })
    assert.equal(fake.vms.get(200), undefined)
    const vm = [...fake.vms.values()].find(
      (entry) => entry.name === 'mason-m0-tm-a',
    )!
    assert.deepEqual(
      [vm.parent, vm.cores, vm.memory, vm.disk / GIB, vm.status],
      [201, 2, 3072, 30, 'running'],
    )
    assert.equal(
      vm.config.cicustom,
      'user=mason-snippets:snippets/mason-m0-tm-a.yaml',
    )
    assert.equal(readFileSync(snippet, 'utf8'), userData)
    await assert.rejects(
      host().restore('mason-m0-tm-a', 'mason-tm-m0-none'),
      /is not a snapshot on this node/,
    )
    await assert.rejects(
      host().restore('mason-tm-m0-s1', 'mason-tm-m0-s1'),
      /did not make/,
    )
  })

  it('U5.34 a restore that fails keeps the VM, stopped, under its own name with its user data; one that starts deletes it', async () => {
    host()
    setUp()
    await host().create({
      name: 'mason-m0-tm-a',
      image: '9000',
      cpus: 2,
      memoryGb: 2,
      diskGb: 30,
      userData: '#!/bin/sh\necho tm-a\n',
    })
    const snippet = path.join(dir, 'snippets', 'snippets', 'mason-m0-tm-a.yaml')
    const userData = readFileSync(snippet, 'utf8')
    const own = path.join(dir, 'vmhost', 'mason-m0-tm-a.user-data')
    await host().stop('mason-m0-tm-a')
    await host().snapshot('mason-m0-tm-a', 'mason-tm-m0-s1', { keep: true })
    const named = (name: string): FakeProxmoxVm[] =>
      [...fake.vms.values()].filter((entry) => entry.name === name)
    const [first] = named('mason-m0-tm-a')
    const kept = (): void => {
      const vms = named('mason-m0-tm-a')
      assert.deepEqual(
        vms.map((vm) => [vm.vmid, vm.status]),
        [[first!.vmid, 'stopped']],
      )
      assert.equal(readFileSync(snippet, 'utf8'), userData)
      assert.equal(readFileSync(own, 'utf8'), userData)
      assert.deepEqual(
        [...fake.vms.values()].filter((vm) => vm.name.includes('restoring')),
        [],
      )
    }
    for (const [kind, why] of [
      ['qmstart', 'start failed: no such bridge'],
      ['qmclone', 'clone failed: storage full'],
    ] as const) {
      await host().start('mason-m0-tm-a')
      fake.failNext.set(kind, why)
      await assert.rejects(
        host().restore('mason-m0-tm-a', 'mason-tm-m0-s1'),
        new RegExp(why),
      )
      kept()
    }
    // A copy whose delete is refused keeps the name, and the VM stays
    // aside rather than beside it under the same name; destroy finds both.
    await host().start('mason-m0-tm-a')
    fake.failNext.set('qmstart', 'start failed: no such bridge')
    fake.refuseNext.set('DELETE ', 'VM is locked (clone)')
    await assert.rejects(
      host().restore('mason-m0-tm-a', 'mason-tm-m0-s1'),
      /no such bridge/,
    )
    const [copy] = named('mason-m0-tm-a')
    assert.equal(named('mason-m0-tm-a').length, 1)
    assert.notEqual(copy!.vmid, first!.vmid)
    assert.deepEqual(
      named('mason-restoring-m0-tm-a').map((vm) => vm.vmid),
      [first!.vmid],
    )
    await host().destroy('mason-m0-tm-a')
    assert.deepEqual(named('mason-m0-tm-a'), [])
    assert.deepEqual(named('mason-restoring-m0-tm-a'), [])
  })

  it('puts back a VM a restore set aside when the worker stopped before its copy was cloned', async () => {
    host()
    setUp()
    await host().create({
      name: 'mason-m0-tm-a',
      image: '9000',
      cpus: 2,
      memoryGb: 2,
      diskGb: 30,
      userData: '#!/bin/sh\necho tm-a\n',
    })
    await host().stop('mason-m0-tm-a')
    await host().snapshot('mason-m0-tm-a', 'mason-tm-m0-s1', { keep: true })
    const vm = [...fake.vms.values()].find(
      (entry) => entry.name === 'mason-m0-tm-a',
    )!
    vm.name = 'mason-restoring-m0-tm-a'
    assert.deepEqual(await host().get('mason-m0-tm-a'), {
      name: 'mason-m0-tm-a',
      state: 'stopped',
      os: 'linux',
    })
    assert.equal(vm.name, 'mason-m0-tm-a')
    // A restore finds it the same way.
    vm.name = 'mason-restoring-m0-tm-a'
    const restored = await host().restore('mason-m0-tm-a', 'mason-tm-m0-s1')
    assert.equal(restored.state, 'running')
    assert.deepEqual(
      [...fake.vms.values()]
        .filter((entry) => entry.name.endsWith('m0-tm-a'))
        .map((entry) => entry.name),
      ['mason-m0-tm-a'],
    )
    assert.equal(fake.vms.get(vm.vmid), undefined)
    // Neither is a VM that is missing.
    assert.equal((await host().get('mason-m0-tm-z')).state, 'missing')
  })

  it('U5.34b a restore clears the VM one this worker did not live through left aside', async () => {
    host()
    setUp()
    await host().create({
      name: 'mason-m0-tm-a',
      image: '9000',
      cpus: 2,
      memoryGb: 2,
      diskGb: 30,
      userData: '#!/bin/sh\necho tm-a\n',
    })
    const snippet = path.join(dir, 'snippets', 'snippets', 'mason-m0-tm-a.yaml')
    const userData = readFileSync(snippet, 'utf8')
    await host().stop('mason-m0-tm-a')
    await host().snapshot('mason-m0-tm-a', 'mason-tm-m0-s1', { keep: true })
    const named = (name: string): FakeProxmoxVm[] =>
      [...fake.vms.values()].filter((entry) => entry.name === name)
    const [first] = named('mason-m0-tm-a')
    // A restore this worker did not live through left one aside: the next clears it.
    await host().create({
      name: 'mason-restoring-m0-tm-a',
      image: '9000',
      cpus: 1,
      memoryGb: 1,
      diskGb: 10,
      userData: '#!/bin/sh\n',
    })
    const restored = await host().restore('mason-m0-tm-a', 'mason-tm-m0-s1')
    assert.equal(restored.state, 'running')
    const [vm] = named('mason-m0-tm-a')
    assert.notEqual(vm!.vmid, first!.vmid)
    assert.equal(fake.vms.get(first!.vmid), undefined)
    assert.equal(vm!.status, 'running')
    assert.deepEqual(
      [...fake.vms.values()].filter((entry) =>
        entry.name.includes('restoring'),
      ),
      [],
    )
    assert.equal(readFileSync(snippet, 'utf8'), userData)
  })

  it('U5.12 replaces a snapshot of the same name, and a failed delete other than a clone throws', async () => {
    host()
    setUp()
    await host().create({
      name: 'mason-p-1',
      image: '9000',
      cpus: 1,
      memoryGb: 1,
      diskGb: 10,
      userData: 'x',
    })
    await host().snapshot('mason-p-1', 'mason-p-snap')
    await host().create({
      name: 'mason-p-2',
      image: '9000',
      cpus: 1,
      memoryGb: 1,
      diskGb: 10,
      userData: 'x',
    })
    await host().snapshot('mason-p-2', 'mason-p-snap')
    assert.equal(fake.vms.get(200), undefined)
    assert.equal(fake.vms.get(201)!.name, 'mason-p-snap')
    fake.failNext.set('qmdestroy', 'storage is locked')
    await assert.rejects(
      host().deleteSnapshot('mason-p-snap'),
      /storage is locked/,
    )
  })

  it('U5.13 destroys a VM, its disks and its snippet; an unknown one is gone already', async () => {
    host()
    setUp()
    await host().create({
      name: 'mason-e-1',
      image: '9000',
      cpus: 1,
      memoryGb: 1,
      diskGb: 10,
      userData: 'x',
    })
    const snippet = path.join(dir, 'snippets', 'snippets', 'mason-e-1.yaml')
    assert.equal(existsSync(snippet), true)
    await host().destroy('mason-e-1')
    assert.equal(fake.vms.get(200), undefined)
    assert.equal(existsSync(snippet), false)
    assert.ok(
      fake.bodies.some(
        (entry) =>
          entry.method === 'DELETE' &&
          entry.body === '?purge=1&destroy-unreferenced-disks=1',
      ),
    )
    await host().destroy('mason-e-1')
  })

  it('U5.14 tunnels to a VM port at its agent address, and refuses foreign VMs', async () => {
    host()
    setUp()
    await host().create({
      name: 'mason-t-1',
      image: '9000',
      cpus: 1,
      memoryGb: 1,
      diskGb: 10,
      userData: 'x',
    })
    const dialled: string[] = []
    const h = host({
      dial: async (address, port): Promise<Duplex> => {
        dialled.push(`${address}:${port}`)
        return await new Promise<Duplex>((resolve, reject) => {
          const socket = connect({ host: '127.0.0.1', port: fake.port })
          socket.once('connect', () => resolve(socket))
          socket.once('error', reject)
        })
      },
    })
    await assert.rejects(h.tunnel('mason-t-1', 9310), /no address yet/)
    fake.vms.get(200)!.agent = true
    const socket = await h.tunnel('mason-t-1', 9310)
    socket.destroy()
    assert.deepEqual(dialled, ['192.168.100.200:9310'])
    // A caller that gives up while the address is read: nothing is dialled.
    let made = 0
    const vm = createServer((socket) => {
      made++
      socket.destroy()
    })
    await new Promise<void>((resolve) => vm.listen(0, '127.0.0.1', resolve))
    const giveUp = new AbortController()
    const late = host()
    Object.assign(late, {
      ip: async (): Promise<string> => {
        giveUp.abort()
        return await Promise.resolve('127.0.0.1')
      },
    })
    await assert.rejects(
      late.tunnel(
        'mason-t-1',
        (vm.address() as AddressInfo).port,
        false,
        giveUp.signal,
      ),
      { name: 'AbortError' },
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(made, 0)
    vm.close()
    await assert.rejects(h.tunnel('mason-t-1', 0), /Invalid port/)
    await assert.rejects(h.tunnel('refmanager', 22), /not a Mason VM/)
    await assert.rejects(h.tunnel('mason-other', 22), /did not make/)
  })

  it("U5.15 screen sharing: a password of Mason's for the VM, and each connection a new vncproxy answered for the client", async () => {
    host()
    setUp()
    await host().create({
      name: 'mason-v-1',
      image: '9000',
      cpus: 1,
      memoryGb: 1,
      diskGb: 10,
      userData: 'x',
    })
    const { port, password } = await host().vnc('mason-v-1')
    assert.equal(port, 0)
    assert.match(password, /^[A-Za-z0-9]{8}$/)
    assert.equal((await host().vnc('mason-v-1')).password, password)
    assert.equal(
      statSync(path.join(dir, 'vmhost', 'mason-v-1.vnc')).mode & 0o777,
      0o600,
    )
    for (const round of [1, 2]) {
      const stream = await host().tunnel('mason-v-1', 0, true)
      assert.equal((await readN(stream, 12)).toString(), 'RFB 003.008\n')
      stream.write('RFB 003.008\n')
      assert.deepEqual([...(await readN(stream, 2))], [1, 2])
      stream.write(Buffer.from([2]))
      const challenge = await readN(stream, 16)
      stream.write(vncResponse(challenge, password))
      assert.deepEqual([...(await readN(stream, 4))], [0, 0, 0, 0])
      stream.write(Buffer.from([1]))
      const init = await readN(stream, 24 + 'VM console'.length)
      assert.equal(init.subarray(24).toString(), 'VM console')
      stream.write('ping')
      assert.equal((await readN(stream, 4)).toString(), 'ping')
      stream.destroy()
      assert.equal(fake.vncConnections, round)
    }
    // The client's password is Mason's: a wrong one is refused before any vncproxy.
    const calls = fake.calls.filter((call) => call.includes('/vncproxy')).length
    const stream = await host().tunnel('mason-v-1', 0, true)
    await readN(stream, 12)
    stream.write('RFB 003.008\n')
    await readN(stream, 2)
    stream.write(Buffer.from([2]))
    const challenge = await readN(stream, 16)
    stream.write(vncResponse(challenge, 'wrong!!!'))
    assert.deepEqual([...(await readN(stream, 4))], [0, 0, 0, 1])
    assert.equal(
      fake.calls.filter((call) => call.includes('/vncproxy')).length,
      calls,
    )
    // Retiring the VM forgets its password.
    await host().snapshot('mason-v-1', 'mason-v-snap')
    assert.equal(existsSync(path.join(dir, 'vmhost', 'mason-v-1.vnc')), false)
  })

  it('U5.16 runs a script as root through the guest agent, waiting for it to start', async () => {
    host()
    setUp()
    await host().create({
      name: 'mason-g-1',
      image: '9000',
      cpus: 1,
      memoryGb: 1,
      diskGb: 10,
      userData: 'x',
    })
    fake.agentDown = 2
    const result = await host().provision('mason-g-1', 'echo hi\n', {
      asRoot: true,
    })
    assert.deepEqual(result, { code: 0, output: 'done\n' })
    assert.deepEqual(fake.scripts, ['echo hi\n'])
    assert.ok(
      fake.bodies.some(
        (entry) =>
          entry.path.endsWith('/agent/exec') &&
          entry.body === 'command=bash&command=-s&input-data=echo+hi%0A',
      ),
    )
    fake.execResult = { exitcode: 3, out: 'a\n', err: 'b\n' }
    assert.deepEqual(await host().provision('mason-g-1', 'false'), {
      code: 3,
      output: 'a\nb\n',
    })
    let now = 0
    fake.agentDown = 100
    const slow = host({ now: () => (now += 60_000), agentWaitMs: 120_000 })
    await assert.rejects(
      slow.provision('mason-g-1', 'true'),
      /guest agent did not answer/,
    )
  })

  it('U5.17 trusts the API by its certificate pin, and refuses another certificate or token', async () => {
    const api = new ProxmoxApi(fake.config(), { base: fake.base })
    assert.equal(await api.get('/cluster/nextid'), '200')
    const other = publicKeyPin(createCertificate(['127.0.0.1']).cert)
    await assert.rejects(
      new ProxmoxApi(fake.config({ pin: other }), { base: fake.base }).get(
        '/cluster/nextid',
      ),
      /does not match the pin/,
    )
    await assert.rejects(
      new ProxmoxApi(fake.config({ secret: 'nope' }), { base: fake.base }).get(
        '/cluster/nextid',
      ),
      (error: unknown) =>
        error instanceof ProxmoxError &&
        error.status === 401 &&
        /invalid token/.test(error.message),
    )
    await assert.rejects(api.get('/nodes/lanpve2/qemu/101/config'), /403/)
  })

  it('U5.29 takes the pin of a renewed certificate from the ledger, so the API is trusted again', async () => {
    const stale = publicKeyPin(createCertificate(['127.0.0.1']).cert)
    const vmhost = host()
    setUp({ pin: stale })
    await assert.rejects(vmhost.list('mason-'), /does not match the pin/)
    // Root reads the certificate the API serves now.
    info = { pin: fake.config().pin }
    await vmhost.facts()
    assert.equal(vmhost.config()!.pin, fake.config().pin)
    assert.deepEqual(await vmhost.list('mason-'), [])
    // Only the helper writes the token file: its pin stays as set up.
    const file = path.join(dir, 'vmhost', 'proxmox-token')
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(
      (JSON.parse(readFileSync(file, 'utf8')) as { pin: string }).pin,
      stale,
    )
  })

  it('U5.18 waits for a task, and gives up on one that does not end', async () => {
    let now = 0
    const api = new ProxmoxApi(fake.config(), {
      base: fake.base,
      sleep: async (): Promise<void> => undefined,
      now: (): number => (now += 1000),
      fetch: (async (url: string) =>
        url.includes('/tasks/')
          ? new Response(JSON.stringify({ data: { status: 'running' } }), {
              status: 200,
            })
          : new Response(
              JSON.stringify({ data: 'UPID:lanpve2:1:qmstart:x:' }),
              { status: 200 },
            )) as never,
    })
    await assert.rejects(api.run('POST', '/x', {}, 5000), /did not end in time/)
    const plain = new ProxmoxApi(fake.config(), {
      fetch: (async () =>
        new Response('<html>bad gateway</html>', {
          status: 502,
          statusText: 'Bad Gateway',
        })) as never,
    })
    await assert.rejects(plain.get('/x'), /502 Bad Gateway$/)
  })

  it('U5.19 writes the guest agent first in the user data, without a second #! line', () => {
    const script = withGuestAgent('#!/bin/sh\necho a\n')
    assert.ok(script.startsWith('#!/bin/bash\n'))
    assert.equal(
      script.split('\n').filter((line) => line.startsWith('#!')).length,
      1,
    )
    assert.ok(script.endsWith('echo a\n'))
    assert.ok(withGuestAgent('echo b').endsWith('echo b'))
  })

  it('U5.20 reads a sums file in both its forms', () => {
    const sums = `${'a'.repeat(64)}  noble-server-cloudimg-amd64.img\n${'b'.repeat(128)} *debian-13-genericcloud-amd64.qcow2\n`
    assert.equal(
      sumFor(sums, 'noble-server-cloudimg-amd64.img'),
      'a'.repeat(64),
    )
    assert.equal(
      sumFor(sums, 'debian-13-genericcloud-amd64.qcow2'),
      'b'.repeat(128),
    )
    assert.equal(sumFor(sums, 'other.img'), undefined)
  })

  /**
   * vmh4 as dclab has it: `vmbr0` holds the default route, VMs without an
   * address use the vnet `vmnet`, the datacenter firewall is on, and the
   * node has two addresses.
   */
  const wanNode = (): void => {
    host()
    fake.publicBridge = {
      iface: 'vmbr0',
      cidr: '198.51.100.143/26',
      gateway: '198.51.100.129',
    }
    fake.firewall = { enable: true, ebtables: true }
    setUp({
      bridge: 'vmnet',
      wan: {
        bridge: 'vmbr0',
        addresses: [
          { ip: '198.51.100.135', mac: '02:50:56:00:a1:35' },
          { ip: '198.51.100.136', mac: '02:50:56:00:a1:36' },
        ],
      },
    })
  }
  const small = {
    image: '9000',
    cpus: 1,
    memoryGb: 1,
    diskGb: 10,
    userData: 'x',
  }
  const byName = (name: string): ReturnType<FakeProxmox['add']> =>
    [...fake.vms.values()].find((vm) => vm.name === name)!
  const until = async (check: () => boolean): Promise<void> => {
    for (let tries = 0; !check(); tries++) {
      if (tries > 500) throw new Error('Timed out')
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  const POOL_RULES: Array<Record<string, string>> = [
    {
      type: 'in',
      action: 'ACCEPT',
      enable: '1',
      proto: 'tcp',
      dport: '9310',
      source: '198.51.100.143',
    },
    { type: 'in', action: 'ACCEPT', enable: '1', proto: 'tcp', dport: '9330' },
    { type: 'in', action: 'ACCEPT', enable: '1', proto: 'icmp' },
  ]

  it('U2.40 counts a VM at its size and holds its address while its clone request is out', async () => {
    wanNode()
    const proxmox = host()
    let release!: () => void
    fake.holdClone = new Promise((resolve) => (release = resolve))
    const made = proxmox.create({
      name: 'mason-tm-h',
      ...small,
      wan: { ip: '198.51.100.136', inbound: 'open' },
    })
    await until(() =>
      fake.calls.some((call) => /^POST \S+\/qemu\/9000\/clone/.test(call)),
    )
    const held = (await proxmox.ledger()).find((vm) => vm.name === 'mason-tm-h')
    release()
    fake.holdClone = undefined
    await made
    assert.deepEqual(
      [held?.cpus, held?.memoryMb, held?.running, held?.wanIps],
      [1, 1024, true, ['198.51.100.136']],
    )
  })

  it('U2.41 a refused clone request frees its name, size and address, for a create and a restore', async () => {
    wanNode()
    const proxmox = host()
    const spec = {
      name: 'mason-tm-r',
      ...small,
      wan: { ip: '198.51.100.136', inbound: 'open' as const },
    }
    fake.refuseNext.set('POST /clone', 'storage busy')
    await assert.rejects(proxmox.create(spec), /storage busy/)
    assert.equal(
      (await proxmox.ledger()).some((vm) => vm.name === 'mason-tm-r'),
      false,
    )
    await proxmox.create(spec)
    assert.equal(byName('mason-tm-r').status, 'running')
    // A restore whose clone is refused puts its VM back, stopped, and
    // counts no copy of it.
    await proxmox.stop('mason-tm-r')
    await proxmox.snapshot('mason-tm-r', 'mason-tm-r-s1', { keep: true })
    await proxmox.start('mason-tm-r')
    fake.refuseNext.set('POST /clone', 'storage busy')
    await assert.rejects(
      proxmox.restore('mason-tm-r', 'mason-tm-r-s1'),
      /storage busy/,
    )
    const kept = (await proxmox.ledger()).filter(
      (vm) => vm.name === 'mason-tm-r',
    )
    assert.deepEqual(
      kept.map((vm) => [vm.running, vm.cpus]),
      [[false, 0]],
    )
    await proxmox.start('mason-tm-r')
    await proxmox.restore('mason-tm-r', 'mason-tm-r-s1')
    assert.equal(byName('mason-tm-r').status, 'running')
  })

  it('U2.1 creates a VM with a public address: its MAC and address in the one config write, then its firewall, then the start', async () => {
    wanNode()
    // The address's prefix and gateway are the capacity read's, under the lock.
    const proxmox = host({
      helper: async (op, args): Promise<unknown> => {
        helperCalls.push(op)
        const snippets = { paths: { snippets: path.join(dir, 'snippets') } }
        if (op === 'proxmox.snippet.write')
          return proxmoxSnippetWrite(args, snippets as HelperContext)
        return fake.nodeInfo(
          op === 'proxmox.capacity'
            ? {
                publicBridge: {
                  iface: 'vmbr0',
                  cidr: '198.51.100.143/26',
                  gateway: '198.51.100.130',
                },
              }
            : {},
        )
      },
    })
    helperCalls.length = 0
    await proxmox.create({
      name: 'mason-tm-a',
      ...small,
      wan: { ip: '198.51.100.136', inbound: 'open' },
    })
    assert.deepEqual(helperCalls, ['proxmox.capacity', 'proxmox.snippet.write'])
    assert.deepEqual(
      fake.calls
        .filter((call) => !call.startsWith('GET'))
        .map((call) => call.split(' ').slice(0, 2).join(' ')),
      [
        'POST /nodes/lanpve2/qemu/9000/clone',
        'PUT /nodes/lanpve2/qemu/200/config',
        'PUT /nodes/lanpve2/qemu/200/resize',
        'PUT /nodes/lanpve2/qemu/200/firewall/options',
        'POST /nodes/lanpve2/qemu/200/firewall/ipset',
        'POST /nodes/lanpve2/qemu/200/firewall/ipset/ipfilter-net0',
        'POST /nodes/lanpve2/qemu/200/status/start',
      ],
    )
    const config = Object.fromEntries(
      new URLSearchParams(
        fake.bodies.find((entry) => entry.path.endsWith('/200/config'))!.body,
      ),
    )
    assert.deepEqual(config, {
      cores: '1',
      sockets: '1',
      memory: '1024',
      net0: 'virtio=02:50:56:00:a1:36,bridge=vmbr0,firewall=1',
      ipconfig0: 'ip=198.51.100.136/26,gw=198.51.100.130',
      cicustom: 'user=mason-snippets:snippets/mason-tm-a.yaml',
      tags: 'mason',
    })
    const vm = fake.vms.get(200)!
    assert.deepEqual(vm.firewall.options, {
      enable: '1',
      ipfilter: '1',
      macfilter: '1',
      policy_in: 'ACCEPT',
      policy_out: 'ACCEPT',
    })
    assert.deepEqual(vm.firewall.rules, [])
    assert.deepEqual(
      [...vm.firewall.ipsets],
      [['ipfilter-net0', ['198.51.100.136']]],
    )
    assert.equal(vm.status, 'running')

    // A pool machine gets the pool's rules: the link from the node, the
    // mesh and ICMP, everything else dropped.
    wanNode()
    await host().create({
      name: 'mason-pool-p-1',
      ...small,
      wan: { ip: '198.51.100.135', inbound: 'pool' },
    })
    const pooled = byName('mason-pool-p-1')
    assert.equal(
      pooled.config.ipconfig0,
      'ip=198.51.100.135/26,gw=198.51.100.129',
    )
    assert.deepEqual(pooled.firewall.options, {
      enable: '1',
      ipfilter: '1',
      macfilter: '1',
      policy_in: 'DROP',
      policy_out: 'ACCEPT',
    })
    assert.deepEqual(pooled.firewall.rules, POOL_RULES)
    assert.deepEqual(pooled.firewall.ipsets.get('ipfilter-net0'), [
      '198.51.100.135',
    ])
    // A master on other ports: the rules open those.
    await host().destroy('mason-pool-p-1')
    await host().create({
      name: 'mason-pool-p-3',
      ...small,
      wan: {
        ip: '198.51.100.135',
        inbound: 'pool',
        ports: { link: 19310, mesh: 19330 },
      },
    })
    assert.deepEqual(
      byName('mason-pool-p-3').firewall.rules,
      POOL_RULES.map((rule) =>
        rule.dport == null ? rule : { ...rule, dport: `1${rule.dport}` },
      ),
    )
  })

  it('U2.2 a VM without an address from a snapshot that had one goes back on the setup bridge with DHCP and no firewall', async () => {
    wanNode()
    fake.add({
      vmid: 500,
      name: 'mason-pool-p-s1',
      template: true,
      tags: 'mason;mason-snapshot',
      pool: 'mason',
      config: {
        net0: 'virtio=02:50:56:00:a1:35,bridge=vmbr0,firewall=1',
        ipconfig0: 'ip=198.51.100.135/26,gw=198.51.100.129',
      },
      firewall: {
        options: { enable: '1', ipfilter: '1', macfilter: '1' },
        rules: POOL_RULES.map((rule) => ({ ...rule })),
        ipsets: new Map([['ipfilter-net0', ['198.51.100.135']]]),
      },
    })
    await host().create({
      name: 'mason-pool-p-2',
      from: 'mason-pool-p-s1',
      cpus: 1,
      memoryGb: 1,
      diskGb: 3,
      userData: 'x',
    })
    const vm = byName('mason-pool-p-2')
    assert.equal(vm.config.net0, 'virtio,bridge=vmnet')
    assert.equal(vm.config.ipconfig0, 'ip=dhcp')
    assert.equal(vm.firewall.options.enable, '0')
    assert.deepEqual(vm.firewall.rules, [])
    assert.equal(vm.firewall.ipsets.size, 0)
    assert.equal(vm.ip, `192.168.100.${vm.vmid % 250}`)
  })

  it('U2.3 refuses an address the node lacks, another VM holds or a create gives out, and any while the bridge or firewall cannot keep it', async () => {
    wanNode()
    const proxmox = host()
    helperCalls.length = 0
    const refused = async (
      call: Promise<unknown>,
      sentence: string,
    ): Promise<void> => {
      await assert.rejects(
        call,
        (error: Error) =>
          error instanceof CapacityError && error.message === sentence,
      )
    }
    const create = (
      name: string,
      ip: string,
      inbound: 'open' | 'pool' = 'open',
    ): Promise<unknown> =>
      proxmox.create({ name, ...small, wan: { ip, inbound } })
    await refused(
      create('mason-tm-x', '198.51.100.140'),
      "198.51.100.140 is not one of lanpve2's public addresses",
    )
    // Another node's VM on the public bridge holds an address by its MAC,
    // another by its static address; one with any other MAC holds none.
    fake.add({
      vmid: 150,
      name: 'outsider',
      status: 'running',
      config: { net0: 'virtio=02:50:56:00:A1:36,bridge=vmbr0' },
    })
    fake.add({
      vmid: 151,
      name: 'static',
      status: 'stopped',
      config: {
        net0: 'virtio=BC:24:11:00:00:09,bridge=vmbr0',
        ipconfig0: 'ip=198.51.100.135/26,gw=198.51.100.129',
      },
    })
    fake.add({
      vmid: 152,
      name: 'stray',
      status: 'running',
      config: { net0: 'virtio=BC:24:11:00:00:0A,bridge=vmbr0' },
    })
    await refused(
      create('mason-tm-x', '198.51.100.136'),
      '198.51.100.136 is held by VM 150 on lanpve2',
    )
    await refused(
      create('mason-tm-x', '198.51.100.135'),
      '198.51.100.135 is held by VM 151 on lanpve2',
    )
    fake.vms.delete(150)
    fake.vms.delete(151)
    // A create in flight holds its address before its network is written.
    let release!: () => void
    fake.holdTasks = new Promise((resolve) => (release = resolve))
    const first = create('mason-tm-a', '198.51.100.136')
    await until(() => fake.calls.some((call) => call.includes('/clone')))
    assert.equal(fake.vms.get(200)!.config.net0, undefined)
    await refused(
      create('mason-tm-b', '198.51.100.136'),
      '198.51.100.136 is being given to a VM on lanpve2',
    )
    release()
    await first
    fake.holdTasks = undefined
    // Mason's own VM holds it once made.
    await refused(
      create('mason-tm-b', '198.51.100.136'),
      `198.51.100.136 is held by VM 200 on lanpve2`,
    )
    // The bridge and the firewall.
    const bridge = fake.publicBridge
    fake.publicBridge = null
    const lost = "vmbr0 no longer holds lanpve2's default route"
    await refused(create('mason-tm-b', '198.51.100.135'), lost)
    fake.publicBridge = { ...bridge!, iface: 'vmbr1' }
    await refused(create('mason-tm-b', '198.51.100.135'), lost)
    fake.publicBridge = bridge
    fake.firewall = { enable: false, ebtables: true }
    await refused(
      create('mason-tm-b', '198.51.100.135'),
      firewallOff('lanpve2'),
    )
    // Without an address, a create passes.
    await proxmox.create({ name: 'mason-tm-nat', ...small })
    fake.firewall = { enable: true, ebtables: false }
    await refused(create('mason-tm-b', '198.51.100.135'), EBTABLES_OFF)
    fake.firewall = { enable: true, ebtables: true }
    // Beside the stray VM on the bridge, the address is free.
    await create('mason-tm-b', '198.51.100.135', 'pool')

    // A restore gives a VM its own address back; the VM it replaces is
    // set aside, stopped, before the clone starts, and deleted once it has.
    await proxmox.stop('mason-tm-a')
    await proxmox.snapshot('mason-tm-a', 'mason-tm-a-s1', { keep: true })
    const old = byName('mason-tm-a').vmid
    fake.calls.length = 0
    await proxmox.restore('mason-tm-a', 'mason-tm-a-s1', {
      wan: { ip: '198.51.100.136', inbound: 'open' },
    })
    const aside = fake.calls.indexOf(
      `PUT /nodes/lanpve2/qemu/${old}/config name=mason-restoring-tm-a`,
    )
    const cloned = fake.calls.findIndex((call) => call.includes('/clone'))
    const removed = fake.calls.indexOf(
      `DELETE /nodes/lanpve2/qemu/${old} purge=1 destroy-unreferenced-disks=1`,
    )
    assert.ok(aside >= 0 && aside < cloned && cloned < removed)
    const restored = byName('mason-tm-a')
    assert.notEqual(restored.vmid, old)
    assert.equal(
      restored.config.net0,
      'virtio=02:50:56:00:a1:36,bridge=vmbr0,firewall=1',
    )
    // A restore the address check refuses keeps its VM.
    await proxmox.stop('mason-tm-a')
    for (const [state, sentence] of [
      [{ firewall: { enable: false, ebtables: true } }, firewallOff('lanpve2')],
      [{ firewall: { enable: true, ebtables: false } }, EBTABLES_OFF],
      [{ publicBridge: null }, lost],
    ] as const) {
      fake.firewall = { enable: true, ebtables: true }
      fake.publicBridge = bridge
      Object.assign(fake, state)
      fake.calls.length = 0
      await refused(
        proxmox.restore('mason-tm-a', 'mason-tm-a-s1', {
          wan: { ip: '198.51.100.136', inbound: 'open' },
        }),
        sentence,
      )
      assert.equal(byName('mason-tm-a').vmid, restored.vmid)
      assert.equal(
        fake.calls.some((call) => call.startsWith('DELETE')),
        false,
      )
      // Nor does a stopped VM that holds an address start.
      await refused(proxmox.start('mason-tm-a'), sentence)
      assert.equal(
        fake.calls.some((call) => call.includes('/status/start')),
        false,
      )
      assert.equal(byName('mason-tm-a').status, 'stopped')
    }
    // A stopped VM on the setup bridge starts with the firewall off.
    await proxmox.stop('mason-tm-nat')
    await proxmox.start('mason-tm-nat')
    assert.equal(byName('mason-tm-nat').status, 'running')
    fake.firewall = { enable: true, ebtables: true }
    fake.publicBridge = bridge
    await proxmox.start('mason-tm-a')
    assert.equal(byName('mason-tm-a').status, 'running')
    // A VM a restore this worker did not live through left aside still has
    // the address's MAC: the next restore is not refused for it, and clears it.
    const leftover = (): void => {
      const own = byName('mason-tm-a')
      fake.vms.set(990, {
        ...structuredClone(own),
        vmid: 990,
        name: 'mason-restoring-tm-a',
        status: 'stopped',
      })
    }
    await proxmox.stop('mason-tm-a')
    leftover()
    await proxmox.restore('mason-tm-a', 'mason-tm-a-s1', {
      wan: { ip: '198.51.100.136', inbound: 'open' },
    })
    assert.equal(fake.vms.get(990), undefined)
    // Destroying the machine takes a leftover with it.
    leftover()
    await proxmox.destroy('mason-tm-a')
    assert.deepEqual(
      [...fake.vms.values()].filter((vm) => vm.name.endsWith('tm-a')),
      [],
    )
    // None of these lock holds read the whole ledger.
    assert.equal(helperCalls.includes('proxmox.ledger'), false)
  })

  it('U2.4 restores a VM with its address, its virtual MAC and its firewall', async () => {
    wanNode()
    await host().create({
      name: 'mason-pool-p-1',
      ...small,
      wan: { ip: '198.51.100.135', inbound: 'pool' },
    })
    await host().stop('mason-pool-p-1')
    await host().snapshot('mason-pool-p-1', 'mason-pool-p-s1', { keep: true })
    await host().restore('mason-pool-p-1', 'mason-pool-p-s1', {
      wan: { ip: '198.51.100.135', inbound: 'pool' },
    })
    const vm = byName('mason-pool-p-1')
    assert.equal(vm.parent, byName('mason-pool-p-s1').vmid)
    assert.deepEqual(
      [vm.config.net0, vm.config.ipconfig0, vm.status, vm.ip],
      [
        'virtio=02:50:56:00:a1:35,bridge=vmbr0,firewall=1',
        'ip=198.51.100.135/26,gw=198.51.100.129',
        'running',
        '198.51.100.135',
      ],
    )
    assert.equal(vm.firewall.options.policy_in, 'DROP')
    assert.deepEqual(vm.firewall.rules, POOL_RULES)
    assert.deepEqual(vm.firewall.ipsets.get('ipfilter-net0'), [
      '198.51.100.135',
    ])
  })

  it('U2.5 a copy whose reset or template step fails is removed, so none keeps the address’s virtual MAC', async () => {
    wanNode()
    await host().create({
      name: 'mason-pool-p-1',
      ...small,
      wan: { ip: '198.51.100.135', inbound: 'pool' },
    })
    await host().stop('mason-pool-p-1')
    const copies = (): string[] =>
      [...fake.vms.values()]
        .filter((vm) => vm.config.net0?.includes('02:50:56:00:a1:35'))
        .map((vm) => vm.name)
    for (const step of ['PUT /config', 'POST /template']) {
      fake.refuseNext.set(step, 'storage busy')
      await assert.rejects(
        host().snapshot('mason-pool-p-1', 'mason-pool-p-s1', { keep: true }),
        /storage busy/,
      )
      assert.equal(
        [...fake.vms.values()].some((vm) => vm.name === 'mason-pool-p-s1'),
        false,
      )
      assert.deepEqual(copies(), ['mason-pool-p-1'])
    }
    // A test machine's own VM is kept as it was.
    await host().snapshot('mason-pool-p-1', 'mason-pool-p-s1', { keep: true })
    assert.equal(byName('mason-pool-p-s1').template, true)
  })

  it('U2.5 a snapshot holds no address: its network goes back on the setup bridge before it becomes a template', async () => {
    wanNode()
    await host().create({
      name: 'mason-pool-p-1',
      ...small,
      wan: { ip: '198.51.100.135', inbound: 'pool' },
    })
    fake.calls.length = 0
    await host().snapshot('mason-pool-p-1', 'mason-pool-p-s1')
    const template = byName('mason-pool-p-s1')
    assert.equal(template.template, true)
    assert.deepEqual(
      [template.config.net0, template.config.ipconfig0],
      ['virtio,bridge=vmnet', 'ip=dhcp'],
    )
    assert.equal(template.firewall.options.enable, '0')
    assert.deepEqual(template.firewall.rules, [])
    assert.equal(template.firewall.ipsets.size, 0)
    const at = (prefix: string): number =>
      fake.calls.findIndex((call) => call.startsWith(prefix))
    const route = `/nodes/lanpve2/qemu/${template.vmid}`
    assert.ok(
      at(`PUT ${route}/firewall/options`) < at(`POST ${route}/template`),
    )
    assert.ok(at(`PUT ${route}/config`) < at(`PUT ${route}/firewall/options`))
  })

  it('U3.18 says whether a destroyed or snapshotted VM gave up a public address, and a NAT VM gave up none', async () => {
    wanNode()
    for (const name of ['mason-pool-p-1', 'mason-tm-a'])
      await host().create({
        name,
        ...small,
        wan: {
          ip: name === 'mason-tm-a' ? '198.51.100.136' : '198.51.100.135',
          inbound: name === 'mason-tm-a' ? 'open' : 'pool',
        },
      })
    for (const name of ['mason-pool-q-1', 'mason-tm-nat'])
      await host().create({ name, ...small })
    assert.deepEqual(
      await host().snapshot('mason-pool-p-1', 'mason-pool-p-s1'),
      { name: 'mason-pool-p-s1', diskGb: 10, released: true },
    )
    assert.deepEqual(
      await host().snapshot('mason-pool-q-1', 'mason-pool-q-s1'),
      { name: 'mason-pool-q-s1', diskGb: 10 },
    )
    // A test machine's snapshot keeps its VM, and its address.
    assert.deepEqual(
      await host().snapshot('mason-tm-a', 'mason-tm-a-s1', { keep: true }),
      { name: 'mason-tm-a-s1', diskGb: 10 },
    )
    assert.equal(await host().destroy('mason-tm-a'), true)
    assert.equal(await host().destroy('mason-tm-nat'), false)
    assert.equal(await host().destroy('mason-tm-gone'), false)
  })

  it('U2.6 changes an address under the lock, refusing one a VM holds or a create gives out', async () => {
    wanNode()
    const proxmox = host()
    const runs: string[] = []
    const change = (ip: string, mac: string | null): Promise<string> =>
      proxmox.changeWan(ip, mac, async () => {
        runs.push(`${ip} ${mac}`)
        return 'done'
      })
    let release!: () => void
    fake.holdTasks = new Promise((resolve) => (release = resolve))
    const made = proxmox.create({
      name: 'mason-tm-a',
      ...small,
      wan: { ip: '198.51.100.136', inbound: 'open' },
    })
    await until(() => fake.calls.some((call) => call.includes('/clone')))
    await assert.rejects(
      change('198.51.100.136', null),
      /^Error: 198.51.100.136 is being given to a VM on lanpve2$/,
    )
    release()
    await made
    fake.holdTasks = undefined
    for (const mac of [null, '02:50:56:00:b1:36'])
      await assert.rejects(
        change('198.51.100.136', mac),
        /^Error: 198.51.100.136 is held by VM 200 on lanpve2$/,
      )
    assert.deepEqual(runs, [])
    // The same MAC, another address, and an address no VM holds pass.
    assert.equal(await change('198.51.100.136', '02:50:56:00:A1:36'), 'done')
    await change('198.51.100.173', '02:50:56:00:a1:73')
    await change('198.51.100.135', null)
    assert.equal(runs.length, 3)
    // A create started meanwhile waits for the change to finish.
    let finish!: () => void
    const held = proxmox.changeWan('198.51.100.173', null, async () => {
      await new Promise<void>((resolve) => (finish = resolve))
    })
    await until(() => finish != null)
    const clones = fake.calls.filter((call) => call.includes('/clone')).length
    const waiting = proxmox.create({ name: 'mason-tm-b', ...small })
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(
      fake.calls.filter((call) => call.includes('/clone')).length,
      clones,
    )
    finish()
    await held
    await waiting
    assert.equal(
      fake.calls.filter((call) => call.includes('/clone')).length,
      clones + 1,
    )
    // Set up Proxmox, which rewrites the token file too, holds the same
    // lock: an address change waits for it.
    let setUpDone!: () => void
    const setting = proxmox.settingUp(
      async () => await new Promise<void>((resolve) => (setUpDone = resolve)),
    )
    await until(() => setUpDone != null)
    const after = change('198.51.100.173', '02:50:56:00:a1:73')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(runs.length, 3)
    setUpDone()
    await setting
    await after
    assert.equal(runs.length, 4)
    // A create queued behind a change that removes its address reads the
    // token file the change wrote, and is refused.
    let removed!: () => void
    const removing = proxmox.changeWan('198.51.100.135', null, async () => {
      await new Promise<void>((resolve) => (removed = resolve))
      setUp({
        bridge: 'vmnet',
        wan: {
          bridge: 'vmbr0',
          addresses: [{ ip: '198.51.100.136', mac: '02:50:56:00:a1:36' }],
        },
      })
    })
    await until(() => removed != null)
    const queued = proxmox.create({
      name: 'mason-tm-c',
      ...small,
      wan: { ip: '198.51.100.135', inbound: 'open' },
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    removed()
    await removing
    await assert.rejects(
      queued,
      (error: unknown) =>
        error instanceof CapacityError &&
        error.message ===
          "198.51.100.135 is not one of lanpve2's public addresses",
    )
    assert.equal(byName('mason-tm-c'), undefined)
  })

  it('U2.8 reports the addresses with the bridge’s network, and each VM’s id and addresses; no network while the route or the firewall refuses them', async () => {
    host()
    setUp()
    assert.equal((await host().facts()).wan, null)
    wanNode()
    await host().create({
      name: 'mason-tm-a',
      ...small,
      wan: { ip: '198.51.100.136', inbound: 'open' },
    })
    const facts = await host().facts()
    assert.deepEqual(facts.wan, {
      bridge: 'vmbr0',
      cidr: '198.51.100.143/26',
      gateway: '198.51.100.129',
      addresses: [
        { ip: '198.51.100.135', mac: '02:50:56:00:a1:35' },
        { ip: '198.51.100.136', mac: '02:50:56:00:a1:36' },
      ],
      refusal: null,
    })
    assert.deepEqual(
      facts.vms.map((vm) => [vm.name, vm.vmid, vm.wanIps]),
      [
        ['refmanager', 101, []],
        ['autobot', 102, []],
        ['relay', 103, []],
        ['edge-internal-tools', 107, []],
        ['mason-tm-a', 200, ['198.51.100.136']],
      ],
    )
    // While any refusal stands, no network and no gateway, and the refusal
    // the worker gives every create.
    const refused = async (): Promise<unknown[]> => {
      const wan = (await host().facts()).wan
      return [wan?.cidr, wan?.gateway, wan?.refusal]
    }
    const pub = fake.publicBridge!
    fake.publicBridge = { ...pub, iface: 'vmbr1' }
    const lost = "vmbr0 no longer holds lanpve2's default route"
    assert.deepEqual(await refused(), [null, null, lost])
    fake.publicBridge = null
    assert.deepEqual(await refused(), [null, null, lost])
    fake.publicBridge = pub
    fake.firewall = { enable: false, ebtables: true }
    assert.deepEqual(await refused(), [null, null, firewallOff('lanpve2')])
    fake.firewall = { enable: true, ebtables: false }
    assert.deepEqual(await refused(), [null, null, EBTABLES_OFF])
    fake.firewall = { enable: true, ebtables: true }
    assert.deepEqual(await refused(), [
      '198.51.100.143/26',
      '198.51.100.129',
      null,
    ])
  })
})
