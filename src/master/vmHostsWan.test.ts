import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { localOperator } from './roles.js'
import { cluster, type Cluster, type WorkerSpec } from '../test/cluster.js'
import { FakeProxmox } from '../test/fakeProxmox.js'
import { FakeTart } from '../test/fakeTart.js'
import type { HostResources } from '../vmhost/capacity.js'
import { VmHost } from '../vmhost/host.js'
import { ProxmoxHost, type ProxmoxConfig } from '../vmhost/proxmox.js'
import {
  asVmHostViews,
  VM_HOSTS_PATH,
  vmHostWanPath,
  type ProxmoxFacts,
} from '../shared/api/vmHosts.js'

const BRIDGE = {
  iface: 'vmbr0',
  cidr: '198.51.100.143/26',
  gateway: '198.51.100.129',
}

/**
 * Root's side of `proxmox.wan` as the worker sees it: the token file's
 * addresses change, and an address outside the bridge's network is refused.
 */
function wanHelper(
  dir: string,
  calls: Array<Record<string, unknown>>,
): (op: string, args: unknown) => Promise<unknown> {
  return async (op, args): Promise<unknown> => {
    if (op !== 'proxmox.wan') return null
    const { ip, mac } = args as { ip: string; mac: string | null }
    calls.push(args as Record<string, unknown>)
    if (!ip.startsWith('198.51.100.'))
      throw new Error(
        `${ip} is not an address for VMs in vmbr0's network 198.51.100.143/26`,
      )
    const file = path.join(dir, 'proxmox-token')
    const config = JSON.parse(readFileSync(file, 'utf8')) as ProxmoxConfig
    const addresses = (config.wan?.addresses ?? []).filter(
      (entry) => entry.ip !== ip,
    )
    if (mac != null) addresses.push({ ip, mac: mac.toLowerCase() })
    config.wan = { bridge: 'vmbr0', addresses }
    writeFileSync(file, JSON.stringify(config))
    return { steps: [mac == null ? `Removed ${ip}` : `Added ${ip}`] }
  }
}

describe('/api/v2/cloud/vm-hosts/:fingerprint/wan/:ip', function () {
  this.timeout(60_000)
  let c: Cluster
  let vmh4: FakeProxmox
  let vmh4Dir: string
  const helperCalls: Array<Record<string, unknown>> = []
  const otherCalls: Array<Record<string, unknown>> = []
  let manager: string
  let developer: string

  /** A Proxmox node's VM host over a fake node, set up or not. */
  const proxmoxWorker = (
    name: string,
    dir: string,
    fake: FakeProxmox,
    config: ProxmoxConfig | undefined,
    calls: Array<Record<string, unknown>>,
  ): WorkerSpec => {
    mkdirSync(dir, { recursive: true })
    if (config != null)
      writeFileSync(path.join(dir, 'proxmox-token'), JSON.stringify(config), {
        mode: 0o600,
      })
    const socket = path.join(dir, 'helper.sock')
    writeFileSync(socket, '')
    return {
      name,
      type: 'pve-linux',
      vmHostOnly: true,
      workerOptions: {
        helperSocket: socket,
        vmHost: new ProxmoxHost({
          dir,
          helper: async (): Promise<unknown> =>
            fake.nodeInfo({ node: name, publicBridge: BRIDGE }),
          resources: (): { cores: number; memoryMb: number } => ({
            cores: 12,
            memoryMb: 62 * 1024,
          }),
          zfsCacheMb: (): number => 0,
          arch: 'x64',
        }),
        helper: wanHelper(dir, calls),
      },
    }
  }

  before(async () => {
    const root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'vmhosts-wan-'),
    )
    vmh4 = new FakeProxmox()
    vmh4.firewall = { enable: true, ebtables: true }
    vmh4Dir = path.join(root, 'vmh4')
    const vmh3 = new FakeProxmox()
    const config = (node: string): ProxmoxConfig => ({
      ...vmh4.config({ bridge: 'vmnet', storage: 'local' }),
      node,
      tokenId: `mason@pve!${node}`,
    })
    const tart = new FakeTart()
    c = await cluster(path.join(root, 'cluster'), {
      workers: [
        proxmoxWorker('vmh4', vmh4Dir, vmh4, config('vmh4'), helperCalls),
        proxmoxWorker(
          'vmh3',
          path.join(root, 'vmh3'),
          vmh3,
          {
            ...config('vmh3'),
            wan: {
              bridge: 'vmbr0',
              addresses: [{ ip: '203.0.113.14', mac: '02:50:56:00:c1:14' }],
            },
          },
          otherCalls,
        ),
        proxmoxWorker(
          'vmh5',
          path.join(root, 'vmh5'),
          new FakeProxmox(),
          undefined,
          otherCalls,
        ),
        {
          name: 'macmini',
          workerOptions: {
            vmHost: new VmHost({
              dir: path.join(root, 'macmini'),
              tart: tart.cli(),
              resources: (): HostResources => ({
                cores: 10,
                memoryMb: 65536,
                diskGb: 994,
                freeDiskGb: 290,
              }),
              brew: (): boolean => true,
            }),
          },
        },
      ],
    })
    await c.until(
      () =>
        ['vmh4', 'vmh3', 'vmh5', 'macmini'].every(
          (name) => c.master.master!.vmHosts.facts(c.fingerprint(name)) != null,
        ),
      10_000,
      'every node reports its VM host',
    )
    const master = c.master.master!
    manager = master.keys.create(localOperator, {
      role: 'manager',
      name: 'mgr',
    }).token
    developer = master.keys.create(localOperator, {
      role: 'developer',
      name: 'dev',
    }).token
  })
  after(async () => {
    await c?.close()
  })

  const stored = (name: string): ProxmoxFacts =>
    c.master.master!.vmHosts.facts(c.fingerprint(name)) as ProxmoxFacts
  const put = async (
    name: string,
    ip: string,
    mac: unknown,
    key = manager,
  ): ReturnType<Cluster['api']> =>
    await c.api('PUT', vmHostWanPath(c.fingerprint(name), ip), { mac }, key)
  const remove = async (
    name: string,
    ip: string,
    key = manager,
  ): ReturnType<Cluster['api']> =>
    await c.api(
      'DELETE',
      vmHostWanPath(c.fingerprint(name), ip),
      undefined,
      key,
    )

  it('U2.6 adds and removes a node’s addresses for managers, answering the new facts, which the master already stores', async () => {
    assert.equal(stored('vmh4').wan, null)
    assert.deepEqual(stored('vmh3').wan?.addresses, [
      { ip: '203.0.113.14', mac: '02:50:56:00:c1:14' },
    ])
    for (const response of [
      await put('vmh4', '198.51.100.136', '02:50:56:00:a1:36', developer),
      await remove('vmh4', '198.51.100.136', developer),
    ])
      assert.equal(response.status, 403)
    const added = await put('vmh4', '198.51.100.136', '02:50:56:00:A1:36')
    assert.equal(added.status, 200, added.text)
    assert.deepEqual(
      [added.json.ok, added.json.steps, added.json.facts.wan],
      [
        true,
        ['Added 198.51.100.136'],
        {
          bridge: 'vmbr0',
          cidr: '198.51.100.143/26',
          gateway: '198.51.100.129',
          addresses: [{ ip: '198.51.100.136', mac: '02:50:56:00:a1:36' }],
          refusal: null,
        },
      ],
    )
    // node.inventory came before the answer.
    assert.deepEqual(stored('vmh4').wan, added.json.facts.wan)
    assert.deepEqual(helperCalls, [
      { dir: vmh4Dir, ip: '198.51.100.136', mac: '02:50:56:00:A1:36' },
    ])
    const removed = await remove('vmh4', '198.51.100.136')
    assert.deepEqual(
      [removed.status, removed.json.ok, removed.json.steps],
      [200, true, ['Removed 198.51.100.136']],
    )
    assert.deepEqual(helperCalls[1], {
      dir: vmh4Dir,
      ip: '198.51.100.136',
      mac: null,
    })
    assert.deepEqual(stored('vmh4').wan, null)
    assert.equal((await put('vmh4', '198.51.100.136', '')).status, 400)
    assert.equal((await put('vmh4', '198.51.100.136', 7)).status, 400)
  })

  it('U2.6 is 409 for a Mac, a node not set up, an offline node, and an address or MAC another node holds, without asking the worker', async () => {
    const tart = await put('macmini', '198.51.100.136', '02:50:56:00:a1:36')
    assert.deepEqual(
      [tart.status, tart.json.error],
      [409, `${c.fingerprint('macmini')} is not a Proxmox node`],
    )
    const bare = await remove('vmh5', '198.51.100.136')
    assert.deepEqual(
      [bare.status, bare.json.error],
      [409, 'vmh5 is not set up for Mason yet: run Set up Proxmox first'],
    )
    assert.equal(
      (await c.api('PUT', vmHostWanPath('nope', '1.2.3.4'), { mac: 'x' }))
        .status,
      404,
    )
    await c.drop('vmh4', 1000, async () => {
      const offline = await put('vmh4', '198.51.100.136', '02:50:56:00:a1:36')
      assert.deepEqual(
        [offline.status, offline.json.error],
        [409, `${c.fingerprint('vmh4')} is offline`],
      )
    })
    const calls = helperCalls.length
    const address = await put('vmh4', '203.0.113.14', '02:50:56:00:a1:99')
    assert.deepEqual(
      [address.status, address.json.error],
      [409, '203.0.113.14 is a public address of vmh3'],
    )
    const mac = await put('vmh4', '198.51.100.136', '02:50:56:00:C1:14')
    assert.deepEqual(
      [mac.status, mac.json.error],
      [409, '02:50:56:00:C1:14 is the virtual MAC of 203.0.113.14 on vmh3'],
    )
    assert.equal(helperCalls.length, calls)
    assert.deepEqual(otherCalls, [])
  })

  it('U2.6 answers a refusal the node makes as 200 ok: false with its facts', async () => {
    const refused = await put('vmh4', '10.0.0.5', '02:50:56:00:a1:05')
    assert.equal(refused.status, 200, refused.text)
    assert.deepEqual(
      [refused.json.ok, refused.json.error, refused.json.steps],
      [
        false,
        "10.0.0.5 is not an address for VMs in vmbr0's network 198.51.100.143/26",
        [],
      ],
    )
    assert.equal(refused.json.facts.backend, 'proxmox')
    // A VM on the node holds an address: its removal is refused before
    // the helper is asked.
    await put('vmh4', '198.51.100.135', '02:50:56:00:a1:35')
    vmh4.add({
      vmid: 150,
      name: 'outsider',
      status: 'running',
      config: { net0: 'virtio=02:50:56:00:a1:35,bridge=vmbr0' },
    })
    const calls = helperCalls.length
    const held = await remove('vmh4', '198.51.100.135')
    assert.deepEqual(
      [held.status, held.json.ok, held.json.error, held.json.steps],
      [200, false, '198.51.100.135 is held by VM 150 on vmh4', []],
    )
    assert.deepEqual(
      held.json.facts.vms.find((vm: { vmid: number }) => vm.vmid === 150)
        .wanIps,
      ['198.51.100.135'],
    )
    assert.equal(helperCalls.length, calls)
  })
})

describe('VM hosts’ public address leases on the master', function () {
  this.timeout(60_000)
  let c: Cluster
  let vmh4Dir: string
  const helperCalls: Array<Record<string, unknown>> = []
  let manager: string

  before(async () => {
    const root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'vmhosts-leases-'),
    )
    const fake = new FakeProxmox()
    fake.firewall = { enable: true, ebtables: true }
    // VM 150, made outside Mason, holds .135 by its virtual MAC.
    fake.add({
      vmid: 150,
      name: 'outsider',
      status: 'running',
      config: { net0: 'virtio=02:50:56:01:0c:f3,bridge=vmbr0' },
    })
    vmh4Dir = path.join(root, 'vmh4')
    mkdirSync(vmh4Dir, { recursive: true })
    writeFileSync(
      path.join(vmh4Dir, 'proxmox-token'),
      JSON.stringify({
        ...fake.config({ bridge: 'vmnet', storage: 'local' }),
        node: 'vmh4',
        tokenId: 'mason@pve!vmh4',
        wan: {
          bridge: 'vmbr0',
          addresses: [
            { ip: '198.51.100.135', mac: '02:50:56:01:0c:f3' },
            { ip: '198.51.100.136', mac: '02:50:56:01:0c:64' },
          ],
        },
      } satisfies ProxmoxConfig),
      { mode: 0o600 },
    )
    const socket = path.join(vmh4Dir, 'helper.sock')
    writeFileSync(socket, '')
    c = await cluster(path.join(root, 'cluster'), {
      workers: [
        {
          name: 'vmh4',
          type: 'pve-linux',
          vmHostOnly: true,
          workerOptions: {
            helperSocket: socket,
            vmHost: new ProxmoxHost({
              dir: vmh4Dir,
              helper: async (): Promise<unknown> =>
                fake.nodeInfo({ node: 'vmh4', publicBridge: BRIDGE }),
              resources: (): { cores: number; memoryMb: number } => ({
                cores: 12,
                memoryMb: 62 * 1024,
              }),
              zfsCacheMb: (): number => 0,
              arch: 'x64',
            }),
            helper: wanHelper(vmh4Dir, helperCalls),
          },
        },
      ],
    })
    await c.until(
      () => c.master.master!.vmHosts.facts(c.fingerprint('vmh4')) != null,
      10_000,
      'vmh4 reports its VM host',
    )
    manager = c.master.master!.keys.create(localOperator, {
      role: 'manager',
      name: 'mgr',
    }).token
  })
  after(async () => {
    await c?.close()
  })

  it('U3.16, U3.17, U3.12, U4.15 lists each address’s holder (a pool pair’s too), refuses to re-MAC or remove a leased one, and refuses to remove the node while a live machine leases one', async () => {
    const master = c.master.master!
    const fp = c.fingerprint('vmh4')
    const db = master.database.db
    const vm = (id: string): string => `mason-${master.masterId}-${id}`
    db.prepare(
      `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,provider_id,address,port,host_key,machine_key,state,created_at,expires_at)
       VALUES(?,'key:k1','U3','[]','{}','ubuntu','24.04','x64','proxmox',?,'local-vmh4','1c-1g-10d',1,1,10,0,'{"publicIp":true,"addressPair":false,"snapshot":true}','inbound',?,?,22,'h','m','ready',1,?)`,
    ).run(
      'tm-pub0000001',
      `host:${fp}`,
      vm('tm-pub0000001'),
      `vm:${vm('tm-pub0000001')}`,
      Date.now() + 3_600_000,
    )
    // .135 is VM 150's: the lease takes .136.
    assert.equal(
      master.hostAddresses.lease(fp, { kind: 'test', id: 'tm-pub0000001' }),
      '198.51.100.136',
    )
    const listed = await c.api('GET', VM_HOSTS_PATH, undefined, manager)
    assert.equal(listed.status, 200, listed.text)
    const view = asVmHostViews(listed.json).find(
      (host) => host.fingerprint === fp,
    )!
    assert.deepEqual(view.addresses, [
      {
        ip: '198.51.100.135',
        mac: '02:50:56:01:0c:f3',
        holder: { kind: 'outside', vmid: 150 },
      },
      {
        ip: '198.51.100.136',
        mac: '02:50:56:01:0c:64',
        holder: { kind: 'test', id: 'tm-pub0000001' },
      },
    ])
    const facts = view.facts as ProxmoxFacts
    assert.deepEqual(
      facts.wan?.addresses.map((entry) => entry.ip),
      ['198.51.100.135', '198.51.100.136'],
    )
    assert.deepEqual(
      facts.vms.map((entry) => [entry.vmid, entry.wanIps]),
      [[150, ['198.51.100.135']]],
    )

    // A leased address keeps its MAC and stays: the worker is not asked.
    const calls = helperCalls.length
    const remac = await c.api(
      'PUT',
      vmHostWanPath(fp, '198.51.100.136'),
      { mac: '02:50:56:01:0c:99' },
      manager,
    )
    assert.deepEqual(
      [remac.status, remac.json.error],
      [409, '198.51.100.136 of vmh4 is leased to test machine tm-pub0000001'],
    )
    const removed = await c.api(
      'DELETE',
      vmHostWanPath(fp, '198.51.100.136'),
      undefined,
      manager,
    )
    assert.deepEqual(
      [removed.status, removed.json.error],
      [409, '198.51.100.136 of vmh4 is leased to test machine tm-pub0000001'],
    )
    assert.equal(helperCalls.length, calls)
    // The same MAC, in any case, changes nothing and passes; so does another address.
    const same = await c.api(
      'PUT',
      vmHostWanPath(fp, '198.51.100.136'),
      { mac: '02:50:56:01:0C:64' },
      manager,
    )
    assert.equal(same.status, 200, same.text)
    const added = await c.api(
      'PUT',
      vmHostWanPath(fp, '198.51.100.173'),
      { mac: '02:50:56:01:0c:84' },
      manager,
    )
    assert.deepEqual([added.status, added.json.ok], [200, true])
    // Once released, the guard lets it go.
    master.hostAddresses.lease(fp, { kind: 'test', id: 'tm-gone0000001' })
    const leased = await c.api(
      'DELETE',
      vmHostWanPath(fp, '198.51.100.173'),
      undefined,
      manager,
    )
    assert.equal(leased.status, 409)
    master.hostAddresses.release(
      { kind: 'test', id: 'tm-gone0000001' },
      'destroy',
    )
    const freed = await c.api(
      'DELETE',
      vmHostWanPath(fp, '198.51.100.173'),
      undefined,
      manager,
    )
    assert.deepEqual([freed.status, freed.json.ok], [200, true])
    await c.api(
      'PUT',
      vmHostWanPath(fp, '198.51.100.173'),
      { mac: '02:50:56:01:0c:84' },
      manager,
    )

    // U4.15: while sample2 is a pool pair on .173, the listing names it, and
    // no publicIp lease takes it.
    db.prepare(
      "INSERT INTO settings(area,value,updated_at,updated_by) VALUES('addressPairs',?,1,'test')",
    ).run(
      JSON.stringify({
        pairs: [
          {
            name: 'sample2.example-ip.test',
            ip: '198.51.100.173',
            account: 'do-a',
            region: 'local-vmh4',
            domain: 'example-ip.test',
            label: 'sample2',
            recordId: '3',
            addedAt: 1,
            addedBy: 'test',
            host: fp,
          },
        ],
      }),
    )
    const paired = asVmHostViews(
      (await c.api('GET', VM_HOSTS_PATH, undefined, manager)).json,
    ).find((host) => host.fingerprint === fp)!
    assert.deepEqual(paired.addresses![2], {
      ip: '198.51.100.173',
      mac: '02:50:56:01:0c:84',
      holder: { kind: 'pair', name: 'sample2.example-ip.test' },
    })
    assert.deepEqual(master.hostAddresses.free(fp), [])
    assert.deepEqual(
      master.addressPairs
        .list(false)
        .pairs.map((pair) => [pair.state, pair.host]),
      [['free', { fingerprint: fp, name: 'vmh4' }]],
    )
    db.prepare("DELETE FROM settings WHERE area='addressPairs'").run()

    // A pool machine leases .173; the node is not removed while either lives.
    const pool = String(
      db
        .prepare(
          "INSERT INTO cloud_machines(pool,provider_id,size,state,created_at,account) VALUES('ci',?,'2c-4g-20d','ready',1,?)",
        )
        .run(vm('ci-1'), `host:${fp}`).lastInsertRowid,
    )
    assert.equal(
      master.hostAddresses.lease(fp, { kind: 'pool', id: pool }),
      '198.51.100.173',
    )
    const refused = await c.api('DELETE', `/api/v2/nodes/${fp}`, undefined)
    assert.deepEqual(
      [refused.status, refused.json.error],
      [
        409,
        `vmh4 leases public addresses to test machine tm-pub0000001, ci · ${pool}; destroy them first`,
      ],
    )
    assert.notEqual(master.registry.get(fp), undefined)
    const open = (): Array<[string, string | null]> =>
      (
        db
          .prepare(
            "SELECT holder, release_via FROM host_address_leases WHERE holder IN ('tm-pub0000001',?) ORDER BY id",
          )
          .all(pool) as Array<{ holder: string; release_via: string | null }>
      ).map((row) => [row.holder, row.release_via])
    assert.deepEqual(open(), [
      ['tm-pub0000001', null],
      [pool, null],
    ])
    // The node is gone for good: the machine's destroy fails unavailable,
    // and its stored facts keep listing what they listed.
    await c.stopWorker('vmh4')
    await c.until(() => master.registry.link(fp) == null, 5000, 'vmh4 offline')
    await master.testMachines.destroy(localOperator, 'tm-pub0000001')
    await master.testMachines.settled('tm-pub0000001')
    assert.equal(master.testMachines.row('tm-pub0000001')!.state, 'destroying')
    db.prepare("UPDATE cloud_machines SET state='retiring' WHERE id=?").run(
      Number(pool),
    )
    assert.deepEqual(open(), [
      ['tm-pub0000001', null],
      [pool, null],
    ])
    const gone = await c.api('DELETE', `/api/v2/nodes/${fp}`, undefined)
    assert.equal(gone.status, 200, gone.text)
    assert.equal(master.registry.get(fp), undefined)
    assert.deepEqual(open(), [
      ['tm-pub0000001', 'host-removed'],
      [pool, 'host-removed'],
    ])
  })
})
