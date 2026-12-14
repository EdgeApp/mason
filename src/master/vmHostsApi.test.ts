import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { localOperator } from './roles.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { FakeTart } from '../test/fakeTart.js'
import { VmHost } from '../vmhost/host.js'
import type { HostResources } from '../vmhost/capacity.js'
import {
  VM_HOSTS_PATH,
  vmHostProxmoxPath,
  vmHostTartPath,
  vmHostTemplatesPath,
} from '../shared/api/vmHosts.js'

describe('/api/v2/cloud/vm-hosts', function () {
  this.timeout(60_000)
  let c: Cluster
  let tart: FakeTart
  let fp: string

  before(async () => {
    const dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'vmhosts-api-'),
    )
    tart = new FakeTart()
    tart.installed = false
    const socket = path.join(dir, 'helper.sock')
    writeFileSync(socket, '')
    c = await cluster(path.join(dir, 'cluster'), {
      workers: [
        {
          name: 'macmini',
          workerOptions: {
            helperSocket: socket,
            helper: async (op): Promise<unknown> => {
              if (op !== 'tart.install') return null
              tart.installed = true
              return {
                tartVersion: '2.43.0',
                homebrew: '7.0.20',
                homebrewInstalled: false,
              }
            },
            vmHost: new VmHost({
              dir: path.join(dir, 'vmhost'),
              tart: tart.cli(),
              resources: (): HostResources => ({
                cores: 10,
                memoryMb: 65536,
                diskGb: 994,
                freeDiskGb: 290,
              }),
              brew: (): boolean => true,
              sleep: async (): Promise<void> => undefined,
            }),
          },
        },
        { name: 'linux' },
      ],
    })
    fp = c.fingerprint('macmini')
    await c.until(
      () => c.master.master!.vmHosts.facts(fp) != null,
      10_000,
      'macmini reports its VM host',
    )
  })
  after(async () => {
    await c?.close()
  })

  it('U3.7 lists only the nodes that host VMs, and installs Tart on one, for managers only', async () => {
    const listed = await c.api('GET', VM_HOSTS_PATH)
    assert.equal(listed.status, 200)
    assert.deepEqual(
      listed.json.map(
        (view: {
          name: string
          online: boolean
          facts: {
            cores: number
            subscribableGb: number
            tartVersion: string | null
          }
        }) => [
          view.name,
          view.online,
          view.facts.cores,
          view.facts.subscribableGb,
          view.facts.tartVersion,
        ],
      ),
      [['macmini', true, 10, 58, null]],
    )
    const master = c.master.master!
    const developer = master.keys.create(localOperator, {
      role: 'developer',
      name: 'dev',
    }).token
    const manager = master.keys.create(localOperator, {
      role: 'manager',
      name: 'mgr',
    }).token
    assert.equal(
      (await c.api('GET', VM_HOSTS_PATH, undefined, developer)).status,
      403,
    )
    assert.equal(
      (await c.api('POST', vmHostTartPath(fp), {}, developer)).status,
      403,
    )
    assert.equal(
      (await c.api('POST', vmHostTartPath('nope'), {}, manager)).status,
      404,
    )
    assert.equal(
      (await c.api('POST', vmHostTartPath(c.fingerprint('linux')), {}, manager))
        .status,
      404,
    )
    const installed = await c.api('POST', vmHostTartPath(fp), {}, manager)
    assert.equal(installed.status, 200)
    assert.deepEqual(
      [installed.json.ok, installed.json.log, installed.json.facts.tartVersion],
      [true, 'Installed Tart 2.43.0\n', '2.43.0'],
    )
    assert.equal(
      (await c.api('GET', VM_HOSTS_PATH, undefined, manager)).json[0].facts
        .tartVersion,
      '2.43.0',
    )
    // A Mac is no Proxmox node: neither setup nor a template.
    const setup = await c.api(
      'POST',
      vmHostProxmoxPath(fp),
      { storage: 'local-zfs', bridge: 'vmbr0' },
      manager,
    )
    assert.equal(setup.status, 409)
    assert.match(setup.json.error, /not a Proxmox node/)
    assert.equal(
      (
        await c.api(
          'POST',
          vmHostTemplatesPath(fp),
          { distro: 'ubuntu-24.04' },
          developer,
        )
      ).status,
      403,
    )
    assert.equal(
      (
        await c.api(
          'POST',
          vmHostTemplatesPath(fp),
          { distro: 'ubuntu-24.04' },
          manager,
        )
      ).status,
      409,
    )
  })

  it('U3.8 keeps an offline host’s last facts, and refuses to install on it', async () => {
    await c.stopWorker('macmini')
    await c.until(
      () => c.master.master!.registry.link(fp) == null,
      10_000,
      'the master sees macmini go',
    )
    const listed = await c.api('GET', VM_HOSTS_PATH)
    assert.deepEqual(
      listed.json.map(
        (view: {
          name: string
          online: boolean
          facts: { tartVersion: string | null }
        }) => [view.name, view.online, view.facts.tartVersion],
      ),
      [['macmini', false, '2.43.0']],
    )
    const refused = await c.api('POST', vmHostTartPath(fp), {})
    assert.equal(refused.status, 409)
    assert.match(refused.json.error, /offline/)
  })
})
