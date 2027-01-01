import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { LinkError } from '../../link/link.js'
import { pinnedFetch } from '../../node/pinnedFetch.js'
import { cluster, type Cluster } from '../../test/cluster.js'
import { FakeTart } from '../../test/fakeTart.js'
import { FakeVmHost } from '../../test/fakeVmHost.js'
import { VmHost } from '../../vmhost/host.js'
import type { HostResources } from '../../vmhost/capacity.js'
import { cloneIdentity, LINUX_IDENTITY_RESET } from '../../vmhost/identity.js'
import { version } from '../../version.js'
import type { TartFacts, VmHostFacts } from '../../shared/api/vmHosts.js'
import { MASTER_SESSION_COOKIE } from '../auth.js'
import type { RemoteVmHost } from '../vmhosts.js'
import {
  cloudArea,
  installRelease,
  poolMachineFacts,
  poolMakesMacs,
  poolPlatform,
  providerLabel,
  type CloudSetting,
} from './pools.js'
import { parseLocalSize, VmHostProvider } from './vmhost.js'
import type { MachineSpec } from './digitalocean.js'
import { ProviderError } from './digitalocean.js'

// API responses are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const admin = { role: 'admin' as const, label: 'paul' }
const MINUTE = 60_000
const idOf = (fingerprint: string): string =>
  createHash('sha256').update(fingerprint).digest('hex').slice(0, 10)

/** A Mac's facts as macmini's: 10 cores, 58 GB to give, Tart installed. */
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
  images: [
    {
      id: 'ubuntu',
      label: 'Ubuntu',
      os: 'linux',
      ref: 'ghcr.io/cirruslabs/ubuntu:24.04',
      minDiskGb: 20,
      pulled: true,
    },
    {
      id: 'macos-tahoe-base',
      label: 'macOS Tahoe',
      os: 'darwin',
      ref: 'ghcr.io/cirruslabs/macos-tahoe-base:latest',
      minDiskGb: 50,
      pulled: false,
    },
  ],
  ...extra,
})

describe('VM host pools', function () {
  this.timeout(120_000)

  it('U4.4 validates a host pool against the host: vCPUs, memory, 10 GB disk steps from the image, the macOS cap, Tart', () => {
    let known: VmHostFacts | undefined = facts()
    const area = cloudArea(
      () => [],
      (fingerprint) =>
        fingerprint === 'macmini-fp' && known != null
          ? { name: 'macmini', facts: known }
          : undefined,
    )
    const validate = (pool: Record<string, unknown>): CloudSetting =>
      area.validate(
        {
          pools: [
            {
              name: 'linux-local',
              type: 'linux-local',
              account: 'host:macmini-fp',
              image: 'ubuntu',
              ...pool,
            },
          ],
        },
        undefined,
        { actor: admin, now: 0 },
      ) as unknown as CloudSetting
    const made = validate({ cpus: 2, memoryGb: 2, diskGb: 20 }).pools[0]!
    assert.deepEqual(
      [
        made.provider,
        made.region,
        made.size,
        made.cpus,
        made.memoryGb,
        made.diskGb,
        made.maxNodes,
        made.maxHoursPerNode,
      ],
      ['tart', 'local', '2c-2g-20d', 2, 2, 20, 1, 24],
    )
    assert.deepEqual(parseLocalSize(made.size), {
      cpus: 2,
      memoryGb: 2,
      diskGb: 20,
    })
    assert.equal(parseLocalSize('s-1vcpu-1gb'), undefined)
    // Without sizes: two vCPUs, 2 GB (4 for macOS) and the image's disk.
    assert.equal(validate({}).pools[0]!.size, '2c-2g-20d')
    assert.equal(
      validate({ image: 'macos-tahoe-base' }).pools[0]!.size,
      '2c-4g-50d',
    )
    // Tart runs macOS with 2 vCPUs and 4 GB at the least.
    assert.throws(
      () => validate({ image: 'macos-tahoe-base', cpus: 1 }),
      /pool.cpus is a whole number from 2 to 10/,
    )
    assert.throws(
      () => validate({ image: 'macos-tahoe-base', memoryGb: 2 }),
      /pool.memoryGb is a whole number from 4 to 58/,
    )
    assert.equal(validate({ cpus: 1, memoryGb: 1 }).pools[0]!.size, '1c-1g-20d')
    // Exactly full is accepted: disk up to what the Mac has free.
    assert.equal(
      validate({ cpus: 10, memoryGb: 58, diskGb: 290 }).pools[0]!.size,
      '10c-58g-290d',
    )
    assert.throws(
      () => validate({ cpus: 11 }),
      /pool.cpus is a whole number from 1 to 10/,
    )
    assert.throws(
      () => validate({ memoryGb: 59 }),
      /pool.memoryGb is a whole number from 1 to 58/,
    )
    assert.throws(
      () => validate({ diskGb: 35 }),
      /Pool linux-local: pool.diskGb is a multiple of 10 from 20 to 290/,
    )
    assert.throws(
      () => validate({ diskGb: 10 }),
      /pool.diskGb is a whole number from 20 to 290/,
    )
    assert.throws(
      () => validate({ image: 'macos-tahoe-base', diskGb: 40 }),
      /from 50 to 290/,
    )
    assert.equal(
      validate({ image: 'macos-tahoe-base', maxNodes: 2 }).pools[0]!.maxNodes,
      2,
    )
    assert.throws(
      () => validate({ image: 'macos-tahoe-base', maxNodes: 3 }),
      /pool.maxNodes is a whole number from 1 to 2/,
    )
    assert.equal(validate({ maxNodes: 50 }).pools[0]!.maxNodes, 50)
    assert.equal(validate({ maxNodes: 200 }).pools[0]!.maxNodes, 200)
    assert.throws(
      () => validate({ image: 'windows' }),
      /pool.image: macmini offers no image windows/,
    )
    assert.throws(
      () => validate({ account: 'host:other' }),
      /pool.account: no VM host other/,
    )
    // An 8 GB Mac keeps 2 GB for VMs: it runs no macOS VM, and says so.
    known = facts({ subscribableGb: 2 })
    assert.throws(
      () => validate({ image: 'macos-tahoe-base', memoryGb: 4 }),
      /pool.image: macmini has 2 GB for VMs; macOS Tahoe needs 4/,
    )
    assert.equal(validate({ memoryGb: 2 }).pools[0]!.size, '2c-2g-20d')
    known = facts({ cores: 1 })
    assert.throws(
      () => validate({ image: 'macos-tahoe-base' }),
      /pool.image: macmini has 1 cores for VMs; macOS Tahoe needs 2/,
    )
    known = facts({ tartVersion: null })
    assert.throws(
      () => validate({}),
      /macmini has no Tart yet: install it from Add a pool on macmini, on the Cloud page, first/,
    )
    known = undefined
    assert.throws(() => validate({}), /no VM host macmini-fp/)
  })

  it('U4.20 a stored host pool saves again as it is after its host fills up or goes, and a changed one is checked afresh', () => {
    let known: VmHostFacts | undefined = facts()
    const area = cloudArea(
      () => [],
      (fingerprint) =>
        fingerprint === 'macmini-fp' && known != null
          ? { name: 'macmini', facts: known }
          : undefined,
    )
    const pool = (
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      name: 'linux-local',
      type: 'linux-local',
      account: 'host:macmini-fp',
      image: 'ubuntu',
      cpus: 4,
      memoryGb: 8,
      diskGb: 200,
      ...extra,
    })
    const other = (
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> =>
      pool({ name: 'other', type: 'other', ...extra })
    const save = (
      pools: Array<Record<string, unknown>>,
      previous?: CloudSetting,
    ): CloudSetting =>
      area.validate({ pools }, previous as never, {
        actor: admin,
        now: 0,
      }) as unknown as CloudSetting
    const stored = save([pool(), other()])
    // The Mac fills up and then reports no Tart: both pools still save,
    // and a change to one leaves the other as it was.
    known = facts({ freeDiskGb: 50, freeCores: 1, tartVersion: null })
    const renamed = save([pool({ ttlMinutes: 30 }), other()], stored)
    assert.deepEqual(
      renamed.pools.map((entry) => [entry.name, entry.size, entry.ttlMinutes]),
      [
        ['linux-local', '4c-8g-200d', 30],
        ['other', '4c-8g-200d', 60],
      ],
    )
    // Deleting one keeps the other, after the node is removed too.
    known = undefined
    assert.deepEqual(
      save([other()], renamed).pools.map((entry) => entry.name),
      ['other'],
    )
    // A new shape is checked against the host as it is now, naming the pool.
    known = facts({ freeDiskGb: 50 })
    assert.throws(
      () => save([pool({ diskGb: 210 }), other()], stored),
      /Pool linux-local: pool.diskGb is a whole number from 20 to 50/,
    )
    // A new pool on the full host is refused, too.
    assert.throws(
      () => save([pool(), other(), pool({ name: 'new', type: 'new' })], stored),
      /Pool new: pool.diskGb is a whole number from 20 to 50/,
    )
  })

  it('U3.1 a pool’s machines have the system and architecture its platform names', () => {
    assert.deepEqual(poolMachineFacts({ provider: 'nomac', image: 'macos' }), {
      os: 'macos',
      arch: 'arm64',
    })
    assert.deepEqual(
      poolMachineFacts({ provider: 'digitalocean', image: 'ubuntu-24-04-x64' }),
      { os: 'linux', arch: 'x64' },
    )
    assert.deepEqual(poolMachineFacts({ provider: 'tart', image: 'ubuntu' }), {
      os: 'linux',
      arch: 'arm64',
    })
    assert.deepEqual(
      poolMachineFacts({ provider: 'tart', image: 'macos-tahoe-base' }),
      { os: 'macos', arch: 'arm64' },
    )
    const proxmox = { provider: 'proxmox', image: '9000' } as const
    assert.deepEqual(poolMachineFacts(proxmox, 'x64'), {
      os: 'linux',
      arch: 'x64',
    })
    assert.deepEqual(poolMachineFacts(proxmox, 'arm64'), {
      os: 'linux',
      arch: 'arm64',
    })
    // Until the host reports, as poolPlatform says.
    assert.deepEqual(poolMachineFacts(proxmox), { os: 'linux', arch: 'x64' })
  })

  it('U4.10 a pool’s machines are Macs for NoMac and macOS images, and install the release for their platform', () => {
    const tart = (image: string): { provider: 'tart'; image: string } => ({
      provider: 'tart',
      image,
    })
    assert.equal(poolMakesMacs(tart('macos-tahoe-base')), true)
    assert.equal(poolMakesMacs(tart('ubuntu')), false)
    assert.equal(poolMakesMacs({ provider: 'nomac', image: 'macos' }), true)
    assert.equal(
      poolMakesMacs({ provider: 'digitalocean', image: 'ubuntu-24-04-x64' }),
      false,
    )
    assert.equal(poolPlatform(tart('macos-tahoe-base')), 'darwin-arm64')
    assert.equal(poolPlatform(tart('ubuntu')), 'linux-arm64')
    // A Proxmox VM is the node's own architecture.
    const proxmox = { provider: 'proxmox', image: '9000' } as const
    assert.equal(poolPlatform(proxmox, 'arm64'), 'linux-arm64')
    assert.equal(poolPlatform(proxmox, 'x64'), 'linux-x64')
    assert.equal(poolPlatform(proxmox), 'linux-x64')
    assert.equal(
      poolPlatform({ provider: 'nomac', image: 'macos' }),
      'darwin-arm64',
    )
    assert.equal(
      poolPlatform({ provider: 'digitalocean', image: 'ubuntu-24-04-x64' }),
      'linux-x64',
    )
    assert.equal(
      providerLabel('mason-pool-x-1', 'tart'),
      'Tart: mason-pool-x-1',
    )
  })

  it('U4.19 a machine that already runs the release, a clone of its pool’s snapshot, does not download it again', () => {
    const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'install-')))
    // A curl that only says it was asked: no GitHub in a test.
    mkdirSync(path.join(home, 'bin'))
    writeFileSync(
      path.join(home, 'bin/curl'),
      `#!/bin/sh\necho curl >> "${home}/asked"\nexit 22\n`,
      { mode: 0o755 },
    )
    const app = path.join(home, 'opt/mason')
    const install = (): { code: number | null; stdout: string } => {
      const result = spawnSync(
        '/bin/bash',
        [
          '-c',
          `set -euo pipefail\n${installRelease({ repository: 'EdgeApp/mason', version: '2.5.0' }, 'sudo').replaceAll('/opt/mason', app)}`,
        ],
        {
          env: { HOME: home, PATH: `${home}/bin:/usr/bin:/bin` },
          encoding: 'utf8',
        },
      )
      return { code: result.status, stdout: result.stdout }
    }
    // A new VM downloads install.sh.
    assert.notEqual(install().code, 0)
    assert.equal(readFileSync(path.join(home, 'asked'), 'utf8'), 'curl\n')
    // A clone already has it: nothing is asked of GitHub.
    mkdirSync(path.join(app, '2.5.0/bin'), { recursive: true })
    writeFileSync(path.join(app, '2.5.0/bin/mason'), '#!/bin/sh\n', {
      mode: 0o755,
    })
    symlinkSync('2.5.0', path.join(app, 'current'))
    assert.deepEqual(install(), {
      code: 0,
      stdout: 'Mason 2.5.0 is already installed\n',
    })
    assert.equal(readFileSync(path.join(home, 'asked'), 'utf8'), 'curl\n')
    // Another release is installed over it.
    const other = installRelease(
      { repository: 'EdgeApp/mason', version: '2.6.0' },
      'root',
    )
    assert.match(other, /readlink "\/opt\/mason\/current"/)
    assert.match(
      other,
      /\n {2}bash \/root\/mason-install\.sh --version 2\.6\.0\n/,
    )
  })

  it('U5.5 a VM host provider tells its pool each first boot started, finished and failed, with the provider’s error', async () => {
    const fake = new FakeVmHost(
      mkdtempSync(
        path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'boots-'),
      ),
    )
    fake.cores = 100
    const events: string[] = []
    const provider = new VmHostProvider(fake as unknown as RemoteVmHost, {
      firstBootPollMs: 5,
      onSetup: (name, text): void => {
        events.push(`${name}: ${text}`)
      },
    })
    const spec = (name: string, userData: string): MachineSpec => ({
      name,
      region: 'local',
      size: '2c-2g-20d',
      image: 'ubuntu',
      tags: [],
      userData,
    })
    const said = async (line: string): Promise<void> => {
      for (let i = 0; i < 400 && !events.includes(line); i++)
        await new Promise((resolve) => setTimeout(resolve, 5))
      assert(events.includes(line), `${line}\n${events.join('\n')}`)
    }
    // Tart: over SSH, once it is up.
    const ok = '#!/bin/bash\n# /etc/mason-machine\n'
    await provider.create(spec('vm-1', ok))
    await said('vm-1: first boot finished')
    fake.failing.provision = new Error('connect EHOSTUNREACH 192.168.64.9:22')
    await provider.create(spec('vm-2', ok))
    await said(
      'vm-2: first boot failed: Its first-boot script did not run: connect EHOSTUNREACH 192.168.64.9:22',
    )
    delete fake.failing.provision
    fake.failSetup = 'curl: (6) Could not resolve host: github.com'
    await provider.create(spec('vm-3', '#!/bin/bash\necho hi\n'))
    await said(
      'vm-3: first boot failed: Its first-boot script exited 1: curl: (6) Could not resolve host: github.com',
    )
    fake.failIdentity = 'read-only file system'
    await provider.create(spec('vm-4', ok))
    await said(
      'vm-4: first boot failed: Its identity could not be set (1): read-only file system',
    )
    // Proxmox: through cloud-init, as its guest agent reports.
    fake.kind = 'proxmox'
    fake.firstBoot = 'first-boot 0\nok\n'
    await provider.create(spec('vm-5', ok))
    await said('vm-5: first boot finished')
    fake.firstBoot = 'first-boot 2\ncurl: connect EHOSTUNREACH\n'
    await provider.create(spec('vm-6', ok))
    await said(
      'vm-6: first boot failed: Its first-boot script exited 2: curl: connect EHOSTUNREACH',
    )
    fake.failing.provision = new Error('The guest agent did not answer')
    await provider.create(spec('vm-7', ok))
    await said(
      'vm-7: first boot failed: Its first-boot script did not report: The guest agent did not answer',
    )
    for (const vm of [1, 2, 3, 4, 5, 6, 7])
      assert.equal(events.indexOf(`vm-${vm}: first boot started`) >= 0, true)
    // Each started before it ended.
    assert(
      events.indexOf('vm-1: first boot started') <
        events.indexOf('vm-1: first boot finished'),
    )
  })

  describe('on a master', () => {
    let c: Cluster
    let fake: FakeVmHost
    let offset = 0
    let fp: string
    let account: string
    let tag: string
    const logs: string[] = []
    const assets = [
      `mason-${version}-linux-arm64.tar.gz`,
      `mason-${version}-darwin-arm64.tar.gz`,
      'install.sh',
    ]

    before(async () => {
      const dir = mkdtempSync(
        path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'vmpools-'),
      )
      fake = new FakeVmHost(dir)
      const socket = path.join(dir, 'helper.sock')
      writeFileSync(socket, '')
      c = await cluster(path.join(dir, 'cluster'), {
        workers: [
          {
            name: 'macmini',
            workerOptions: {
              helperSocket: socket,
              vmHost: new VmHost({
                dir: path.join(dir, 'vmhost'),
                tart: new FakeTart().cli(),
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
        ],
        masterOptions: {
          now: () => Date.now() + offset,
          cloud: {
            vmHost: () => fake as unknown as RemoteVmHost,
            releaseAssets: async () => assets,
            github: () => ({ repository: 'EdgeApp/mason', version }),
            tickMs: 200,
            log: (line: string) => {
              logs.push(line)
              if (process.env.MASON_CLOUD_LOG != null) console.error(line)
            },
          },
        },
      })
      fp = c.fingerprint('macmini')
      account = `host:${fp}`
      tag = `mason-pool-${idOf(c.master.identity.fingerprint)}`
      await c.until(
        () => c.master.master!.vmHosts.facts(fp) != null,
        10_000,
        'macmini reports its VM host',
      )
      const repo = c.repo('fixtures/local')
      repo.commit({
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  m.stage('linux', { on: 'linux-local', run: work })
}
export async function work(ctx: Stage) {
  return { node: ctx.node.name }
}
`,
      })
      c.master.master!.saveProject(admin, 'local', {
        repository: repo.url,
        rules: [{ pattern: '*', mode: 'request' }],
      })
    })
    after(async () => {
      await c?.close()
      await fake?.close()
    })

    const pools = (): Json => c.master.master!.pools
    const machines = (): Json[] => pools().machines()
    const run = async (): Promise<string> => {
      const created = await c.api('POST', '/api/v2/runs', {
        project: 'local',
        branch: 'master',
      })
      assert.equal(created.status, 202, created.text)
      return created.json.id as string
    }
    const finish = async (id: string): Promise<Json> =>
      await c.until(
        () => {
          const value = c.master.master!.run(id) as Json
          return ['succeeded', 'failed', 'cancelled'].includes(value.status)
            ? value
            : undefined
        },
        60_000,
        `run ${id}`,
      )
    const setPools = async (
      extra: Record<string, unknown> = {},
      budget = 0,
    ): Promise<void> => {
      await c.master.master!.settings.set(admin, 'cloud', {
        monthlyBudget: budget,
        pools: [
          {
            name: 'linux-local',
            type: 'linux-local',
            account,
            image: 'ubuntu',
            cpus: 2,
            memoryGb: 2,
            diskGb: 20,
            maxNodes: 1,
            ttlMinutes: 1,
            ...extra,
          },
        ],
      })
    }

    it('U4.5 the pools API takes a host pool and refuses one the host cannot run', async () => {
      const refused = await c.api('POST', '/api/v2/cloud/pools', {
        name: 'too-big',
        type: 'linux-local',
        account,
        image: 'ubuntu',
        cpus: '11',
        memoryGb: '2',
        diskGb: '20',
      })
      assert.equal(refused.status, 400, refused.text)
      assert.match(refused.text, /pool.cpus is a whole number from 1 to 10/)
      const made = await c.api('POST', '/api/v2/cloud/pools', {
        name: 'linux-local',
        type: 'linux-local',
        account,
        image: 'ubuntu',
        cpus: '2',
        memoryGb: '2',
        diskGb: '20',
      })
      assert.equal(made.status, 201, made.text)
      assert.deepEqual(
        [made.json.provider, made.json.region, made.json.size],
        ['tart', 'local', '2c-2g-20d'],
      )
    })

    it('U4.6 a demand makes a VM, runs its first boot as root, pairs it at vm:<name> through the host, costs $0 past the budget, and retires it to a snapshot the next starts from', async () => {
      // A $0 budget: a VM host's machines are not held back by it.
      await setPools()
      const first = await run()
      const done = await finish(first)
      assert.equal(done.status, 'succeeded', JSON.stringify(done))
      const spec = fake.created[0]!
      const row = machines()[0]
      assert.equal(spec.name, `${tag}-linux-local-${row.id}`)
      assert.deepEqual(
        [spec.image, spec.from, spec.cpus, spec.memoryGb, spec.diskGb],
        ['ubuntu', undefined, 2, 2, 20],
      )
      // An identity of its own, then its first boot, both as root.
      const [named, boot] = fake.scripts as [
        (typeof fake.scripts)[0],
        (typeof fake.scripts)[0],
      ]
      assert.deepEqual(
        [named.script, named.asRoot],
        [cloneIdentity('linux', spec.name), true],
      )
      assert.equal(fake.vms.get(spec.name)!.hostName, spec.name)
      assert.equal(boot.asRoot, true)
      assert.match(boot.script, /bash \/root\/mason-install\.sh --version /)
      assert.match(boot.script, /mason worker --install --pairing-file /)
      assert.equal(row.address, `vm:${spec.name}:9310`)
      assert.equal(row.state, 'ready')
      assert.deepEqual(fake.tunnels[0], [spec.name, 9310, false])
      const node = c.master.master!.registry.get(row.fingerprint)!
      assert.equal(node.host, `vm:${spec.name}`)
      // The mesh relay closes its streams on its host's link drop.
      assert.equal(pools().vmHostOf(node.host), fp)
      assert.equal(
        c.master.master!.nodeLabel(row.fingerprint),
        `Tart: ${spec.name}`,
      )
      assert.equal(pools().demand('linux-local')?.serving, true)
      assert.equal(await pools().spend(), 0)
      // Its console's password, by machine ID or VM name, for managers.
      const vnc = await c.api('GET', `/api/v2/vnc/linux-local/${row.id}`)
      assert.equal(vnc.status, 200, vnc.text)
      assert.deepEqual(vnc.json, {
        pool: 'linux-local',
        machine: String(row.id),
        name: spec.name,
        password: `vnc-${spec.name}`,
      })
      assert.equal(
        (await c.api('GET', `/api/v2/vnc/linux-local/${spec.name}`)).json
          .password,
        `vnc-${spec.name}`,
      )
      // A signed-in browser's cookie is refused, like the upgrade's.
      const admin = c.master
        .master!.database.db.prepare(
          "SELECT id FROM accounts WHERE role='admin' LIMIT 1",
        )
        .get() as { id: number }
      const browser = await pinnedFetch(
        `${c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')}/api/v2/vnc/linux-local/${row.id}`,
        {
          headers: {
            cookie: `${MASTER_SESSION_COOKIE}=${c.master.master!.auth.start(admin.id, '127.0.0.1').token}`,
          },
        },
        c.master.identity.pin,
      )
      assert.deepEqual(
        [browser.status, ((await browser.json()) as { error: string }).error],
        [401, 'Screen sharing needs an API key: Authorization: Bearer <key>'],
      )
      const missing = await c.api('GET', '/api/v2/vnc/linux-local/999')
      assert.deepEqual(
        [missing.status, missing.json.error],
        [404, 'No machine 999 in the linux-local pool'],
      )
      fake.online = false
      const offline = await c.api('GET', `/api/v2/vnc/linux-local/${row.id}`)
      assert.equal(offline.status, 409)
      fake.online = true
      const listed = await c.api('GET', '/api/v2/cloud/pools')
      assert.equal(listed.json[0].machines[0].name, spec.name)

      // Idle past its minute: scrubbed as a clone, its identity reset over
      // SSH (its worker's release does not), snapshotted and destroyed.
      const machineId = fake.vms.get(spec.name)!.machineId
      offset += 2 * MINUTE
      await c.until(
        () => machines().length === 0,
        20_000,
        'the machine retires',
      )
      const reset = fake.scripts.find(
        (entry) => entry.script === LINUX_IDENTITY_RESET,
      )
      assert.deepEqual([reset?.name, reset?.asRoot], [spec.name, true])
      const snapshots = pools().view().snapshots as Json[]
      assert.equal(snapshots.length, 1)
      // It records the base image its machine was made from.
      assert.equal(snapshots[0].image, 'ubuntu')
      const snapshot = snapshots[0].provider_id as string
      assert.match(snapshot, new RegExp(`^${tag}-linux-local-[0-9t-]+z$`))
      assert.equal(fake.vms.get(snapshot)?.snapshot, true)
      assert.equal(fake.vms.get(snapshot)?.machineId, '')
      assert(!fake.vms.has(spec.name))
      assert.notEqual(machineId, '')
      assert.equal(await pools().spend(), 0)

      // The next machine is a clone of that snapshot.
      const second = await run()
      assert.equal((await finish(second)).status, 'succeeded')
      const next = fake.created[1]!
      assert.deepEqual([next.from, next.image], [snapshot, undefined])
      assert(logs.some((line) => line.includes(`from snapshot ${snapshot}`)))
      offset += 2 * MINUTE
      await c.until(() => machines().length === 0, 20_000, 'it retires')
    })

    it('U4.7 a worker that clears its own identity is not reset over SSH, and a failed reset keeps the previous snapshot', async () => {
      const before = (pools().view().snapshots as Json[])[0].provider_id
      const resets = (): number =>
        fake.scripts.filter((entry) => entry.script === LINUX_IDENTITY_RESET)
          .length
      // The running machine retires: its worker clears its own machine ID.
      fake.workerResets = true
      const count = resets()
      const third = await run()
      assert.equal((await finish(third)).status, 'succeeded')
      offset += 2 * MINUTE
      await c.until(() => machines().length === 0, 20_000, 'it retires')
      assert.equal(resets(), count)
      const kept = (pools().view().snapshots as Json[])[0].provider_id
      assert.notEqual(kept, before)
      assert(!fake.vms.has(before))
      // A reset that fails keeps the snapshot there is.
      fake.workerResets = false
      fake.failReset = true
      const fourth = await run()
      assert.equal((await finish(fourth)).status, 'succeeded')
      offset += 2 * MINUTE
      await c.until(() => machines().length === 0, 20_000, 'it retires')
      assert.equal((pools().view().snapshots as Json[])[0].provider_id, kept)
      assert(
        logs.some((line) =>
          /did not scrub: The identity reset exited 1: The machine ID is still set/.test(
            line,
          ),
        ),
      )
      fake.failReset = false
    })

    it('U4.8 a host with no room waits five minutes, a failed first boot ten, and an offline host is not reconciled', async () => {
      fake.cores = 1
      const answer = pools().demand('linux-local')
      assert.equal(answer?.reason, 'Starting a linux-local machine')
      await c.until(
        () => pools().demand('linux-local')?.serving === false,
        10_000,
        'the refusal',
      )
      assert.match(
        pools().demand('linux-local')!.reason,
        /refused a new linux-local machine \(capacity\): .* needs 2 vCPUs; 1 are free/,
      )
      // Five minutes later it tries again.
      offset += 5 * MINUTE + 1000
      fake.cores = 10
      fake.failSetup = 'curl: (6) Could not resolve host: github.com'
      assert.equal(pools().demand('linux-local')?.serving, true)
      await c.until(
        () =>
          /failed its setup, so the next starts in 10 minutes: Its first-boot script exited 1: curl: \(6\) Could not resolve host: github\.com/.test(
            pools().demand('linux-local')?.reason ?? '',
          ),
        20_000,
        'the setup failure',
      )
      // That machine was a clone of the pool's snapshot: it is kept until
      // three clones in a row fail their first boot.
      const snapshot = (pools().view().snapshots as Json[])[0]
        .provider_id as string
      assert.equal(fake.created.at(-1)!.from, snapshot)
      const clones = (): number =>
        fake.created.filter((spec) => spec.from === snapshot).length
      const before = clones() - 1
      for (const failures of [2, 3]) {
        assert(fake.vms.has(snapshot), `kept after ${failures - 1}`)
        offset += 10 * MINUTE + 1000
        assert.equal(pools().demand('linux-local')?.serving, true)
        await c.until(
          () =>
            clones() - before === failures &&
            /failed its setup/.test(pools().demand('linux-local')?.reason ?? '')
              ? true
              : undefined,
          20_000,
          `setup failure ${failures}`,
        )
      }
      await c.until(
        () => (!fake.vms.has(snapshot) ? true : undefined),
        10_000,
        'the snapshot is dropped',
      )
      assert(
        logs.some((line) =>
          line.includes(
            `The linux-local snapshot failed its first boot 3 times in a row; the next machine starts from the base image`,
          ),
        ),
      )
      fake.failSetup = undefined
      assert.equal(
        [...fake.vms.values()].filter((vm) => vm.snapshot !== true).length,
        0,
      )
      // A VM and a snapshot of this master's the master has no record of go
      // when it reconciles; another master's stay; an offline host waits.
      fake.add({ name: `${tag}-linux-local-999` })
      fake.add({
        name: `${tag}-linux-local-2026-01-01t00-00-00-000z`,
        snapshot: true,
        state: 'stopped',
      })
      fake.add({ name: 'mason-pool-other-linux-1' })
      assert.deepEqual(await pools().reconcile(), {
        machines: 1,
        snapshots: 1,
      })
      assert(fake.vms.has('mason-pool-other-linux-1'))
      fake.online = false
      assert.deepEqual(await pools().reconcile(), {
        machines: 0,
        snapshots: 0,
      })
      assert(
        logs.some((line) =>
          line.startsWith(
            `VM host ${fp} was not reconciled: The fake VM host is offline`,
          ),
        ),
      )
      fake.online = true
      // A pass reconciles it once it answers.
      await c.until(
        () =>
          logs.some((line) => line.startsWith(`VM host ${fp} was reconciled`))
            ? true
            : undefined,
        20_000,
        'the host is reconciled',
      )
      await assert.rejects(
        pools().tunnel('vm:mason-nothing', 9310),
        /No VM host machine for vm:mason-nothing/,
      )
      assert.equal(pools().vmHostOf('vm:mason-nothing'), undefined)
      assert.equal(pools().vmHostOf('nomac:session-1'), undefined)
    })

    it('U4.21 a create whose link drops leaves no VM once the host answers, and a long pull still has its time to pair', async () => {
      offset += 10 * MINUTE + 1000
      // The link drops while the host makes the VM: the host goes on, and
      // is offline when the pool first tries to remove what it made.
      let stray: string | undefined
      fake.afterCreate = (spec): void => {
        fake.afterCreate = undefined
        stray = spec.name
        fake.online = false
        throw new LinkError('The link closed', 'closed')
      }
      assert.equal(pools().demand('linux-local')?.serving, true)
      await c.until(() => stray, 10_000, 'the dropped create')
      await c.until(
        () =>
          /Could not create a linux-local machine: The link closed/.test(
            pools().demand('linux-local')?.reason ?? '',
          )
            ? true
            : undefined,
        10_000,
        'the failure',
      )
      assert(fake.vms.has(stray!))
      fake.online = true
      await c.until(
        () => (!fake.vms.has(stray!) ? true : undefined),
        10_000,
        'the stray VM is removed',
      )
      // A create that pulls its image for two hours, past the 90 minutes a
      // VM has to pair, is timed from when it returned.
      offset += 2 * MINUTE
      fake.afterCreate = (): void => {
        fake.afterCreate = undefined
        offset += 120 * MINUTE
      }
      const id = await run()
      assert.equal((await finish(id)).status, 'succeeded')
      assert(!logs.some((line) => /did not pair in time/.test(line)))
      offset += 2 * MINUTE
      await c.until(() => machines().length === 0, 20_000, 'it retires')
    })

    it('U4.22 an offline host makes no machine rows and no strays: its pool waits, and a refused create is not swept', async () => {
      offset += 10 * MINUTE + 1000
      const rows = (): number =>
        (
          pools()
            .db.prepare('SELECT COUNT(*) AS n FROM cloud_machines')
            .get() as {
            n: number
          }
        ).n
      const registry = c.master.master!.registry as Json
      const link = registry.link
      registry.link = (fingerprint: string): unknown =>
        fingerprint === fp ? undefined : link.call(registry, fingerprint)
      try {
        const before = rows()
        const answer = pools().demand('linux-local')
        assert.equal(answer?.serving, false)
        assert.equal(
          answer?.reason,
          "The linux-local pool's VM host macmini is offline",
        )
        assert.equal(rows(), before)
      } finally {
        registry.link = link
      }
      // The link is up but the host answers that it is offline: the create
      // never left the master, so nothing is left to remove.
      fake.online = false
      try {
        assert.equal(pools().demand('linux-local')?.serving, true)
        await c.until(
          () =>
            /refused a new linux-local machine \(unavailable\)/.test(
              pools().demand('linux-local')?.reason ?? '',
            )
              ? true
              : undefined,
          10_000,
          'the refusal',
        )
        assert.equal(pools().strays.size, 0)
      } finally {
        fake.online = true
      }
    })

    it('U4.24 a host that fails to answer holds up no pass: a get waits for it, and a failed destroy is swept once it answers', async () => {
      offset += 10 * MINUTE + 1000
      const failedPasses = (): number =>
        logs.filter((line) => /Cloud pass failed/.test(line)).length
      const before = failedPasses()
      // Its VM is asked about while the host's link times out: it waits.
      fake.failing.get = new LinkError('The request timed out', 'timeout')
      const id = await run()
      await c.until(
        () =>
          machines().some((row) => row.state === 'pairing') ? true : undefined,
        10_000,
        'a machine pairing',
      )
      await new Promise((resolve) => setTimeout(resolve, 1000))
      delete fake.failing.get
      assert.equal((await finish(id)).status, 'succeeded')
      const name = machines()[0]!.provider_id as string
      // Its destroy is rate-limited when it retires: the row stays
      // retiring, and counts, until the sweep destroys the VM.
      fake.failing.destroy = new ProviderError('Too many requests', 'rate')
      offset += 2 * MINUTE
      await c.until(
        () =>
          logs.some((line) =>
            line.includes(`was not destroyed: Too many requests`),
          )
            ? true
            : undefined,
        20_000,
        'it retires',
      )
      // So is the sweep: asked again, not given up.
      const sweeps = fake.destroys
      await c.until(
        () => (fake.destroys > sweeps + 2 ? true : undefined),
        20_000,
        'the sweep asks again',
      )
      assert(fake.vms.has(name))
      const [retiring] = machines()
      assert.deepEqual(
        [retiring!.state, retiring!.provider_id, retiring!.destroyed_at],
        ['retiring', name, null],
      )
      assert.match(retiring!.error as string, /Too many requests/)
      // A link that drops is asked again too.
      fake.failing.destroy = new LinkError('The link closed', 'closed')
      const closed = fake.destroys
      await c.until(
        () => (fake.destroys > closed + 1 ? true : undefined),
        20_000,
        'the sweep asks again',
      )
      assert.equal(machines()[0]!.state, 'retiring')
      delete fake.failing.destroy
      await c.until(
        () => (!fake.vms.has(name) ? true : undefined),
        10_000,
        'the VM is swept',
      )
      await c.until(
        () => (machines().length === 0 ? true : undefined),
        10_000,
        'its row is destroyed',
      )
      assert.equal(failedPasses(), before)
    })

    it('U4.26 a machine whose destroy is refused for good, or that is discarded while its host is offline, stays counted until it is gone', async () => {
      offset += 10 * MINUTE + 1000
      const ready = async (): Promise<Json> => {
        assert.equal((await finish(await run())).status, 'succeeded')
        return machines().find((row) => row.state === 'ready')!
      }
      // A refusal that is not transient (a revoked token): the row stays
      // retiring with why, and the destroy is asked again an hour later.
      const first = await ready()
      fake.failing.destroy = new ProviderError(
        'Unable to authenticate you',
        'auth',
      )
      offset += 2 * MINUTE
      await c.until(
        () =>
          logs.some((line) =>
            line.includes(
              `Machine ${first.id} was not destroyed: Unable to authenticate you; asking again in an hour`,
            ),
          )
            ? true
            : undefined,
        20_000,
        'the refusal',
      )
      const asked = fake.destroys
      await new Promise((resolve) => setTimeout(resolve, 1500))
      assert.equal(fake.destroys, asked)
      const refused = machines().find((row) => row.id === first.id)!
      assert.deepEqual(
        [refused.state, refused.destroyed_at, refused.error],
        ['retiring', null, 'Unable to authenticate you'],
      )
      delete fake.failing.destroy
      offset += 61 * MINUTE
      await c.until(
        () => (machines().length === 0 ? true : undefined),
        20_000,
        'it is destroyed an hour later',
      )
      assert(!fake.vms.has(first.provider_id as string))
      // A discard while the host is offline leaves its VM to the sweep.
      offset += 10 * MINUTE + 1000
      const second = await ready()
      fake.online = false
      try {
        await pools().discard(
          second,
          pools().providerOf(account),
          'Pairing timed out',
        )
        const left = machines().find((row) => row.id === second.id)!
        assert.equal(left.state, 'retiring')
        assert.match(
          left.error as string,
          /^Pairing timed out; it was not destroyed: /,
        )
        assert(fake.vms.has(second.provider_id as string))
      } finally {
        fake.online = true
      }
      await c.until(
        () =>
          machines().length === 0 && !fake.vms.has(second.provider_id as string)
            ? true
            : undefined,
        20_000,
        'the VM is swept once the host answers',
      )
    })

    it('U4.27 a restart while a host does not answer drops the machine it was making, and reconciles the host once it does', async () => {
      offset += 10 * MINUTE + 1000
      // The master stopped while it made a VM; the host's half-made VM
      // outlived the link.
      const id = Number(
        pools()
          .db.prepare(
            "INSERT INTO cloud_machines(pool,account,state,size,created_at) VALUES(?,?,'creating',?,?)",
          )
          .run('linux-local', account, 'local', 1).lastInsertRowid,
      )
      const halfMade = `${tag}-linux-local-${id}`
      fake.add({ name: halfMade })
      fake.online = false
      // Only what this restart logs.
      const since = logs.length
      try {
        assert.deepEqual(await pools().reconcile(), {
          machines: 1,
          snapshots: 0,
        })
        const dropped = machines().find((row) => row.id === id)
        assert.equal(dropped, undefined)
        // Its pool makes nothing until the host is reconciled.
        assert.deepEqual(pools().demand('linux-local'), {
          pool: 'linux-local',
          skipped: [],
          reason: `Waiting to reconcile the linux-local pool's VM host ${c.master.master!.registry.get(fp)?.name ?? fp}`,
          serving: true,
        })
        await new Promise((resolve) => setTimeout(resolve, 600))
        assert(fake.vms.has(halfMade))
      } finally {
        fake.online = true
      }
      await c.until(
        () =>
          logs
            .slice(since)
            .some((line) => line.startsWith(`VM host ${fp} was reconciled: `))
            ? true
            : undefined,
        20_000,
        'the host is reconciled',
      )
      // The half-made VM goes through the stray sweep, in the host's lane.
      await c.until(
        () => (fake.vms.has(halfMade) ? undefined : true),
        20_000,
        'the half-made VM is destroyed',
      )
      assert.equal((await finish(await run())).status, 'succeeded')
    })

    it('U4.28 a cloud account that fails its reconcile holds up no VM host listed after it', async () => {
      offset += 10 * MINUTE + 1000
      const id = Number(
        pools()
          .db.prepare(
            "INSERT INTO cloud_machines(pool,account,state,size,created_at) VALUES(?,?,'creating',?,?)",
          )
          .run('linux-local', account, 'local', 1).lastInsertRowid,
      )
      const halfMade = `${tag}-linux-local-${id}`
      fake.add({ name: halfMade })
      const p = pools()
      const accounts = p.accounts
      const providerOf = p.providerOf
      p.accounts = (): string[] => ['do-main', ...accounts.call(p)]
      p.providerOf = (name: string): unknown =>
        name === 'do-main'
          ? {
              list: async (): Promise<never> => {
                throw new Error('DigitalOcean answered 503')
              },
            }
          : providerOf.call(p, name)
      try {
        // The half-made VM it has no record of, and the row it was for.
        assert.deepEqual(await p.reconcile(), { machines: 2, snapshots: 0 })
      } finally {
        p.accounts = accounts
        p.providerOf = providerOf
      }
      assert(
        logs.some((line) =>
          line.startsWith(
            'Cloud account do-main was not reconciled: DigitalOcean answered 503',
          ),
        ),
      )
      // The host after it was reconciled: the row is gone, and the VM goes
      // with the stray sweep in the host's lane.
      assert.equal(
        machines().find((row) => row.id === id),
        undefined,
      )
      await c.until(
        () => (fake.vms.has(halfMade) ? undefined : true),
        20_000,
        'the half-made VM is destroyed',
      )
    })

    it('U4.29 a host that reconnects without its VM host facts keeps its VMs, strays and reconcile until they are back', async () => {
      offset += 10 * MINUTE + 1000
      const insert = (state: string, vm?: string): number =>
        Number(
          pools()
            .db.prepare(
              'INSERT INTO cloud_machines(pool,account,state,size,created_at,provider_id) VALUES(?,?,?,?,?,?)',
            )
            .run('linux-local', account, state, 'local', 1, vm ?? null)
            .lastInsertRowid,
        )
      // The master stopped while it made one machine and paired another.
      const creating = insert('creating')
      const pairingVm = `${tag}-linux-local-pairing`
      fake.add({ name: pairingVm })
      const pairing = insert('pairing', pairingVm)
      const unknownVm = `${tag}-linux-local-unknown`
      fake.add({ name: unknownVm })
      const p = pools()
      const providerOf = p.providerOf
      let factless = true
      p.providerOf = (name: string): unknown =>
        factless && name === account ? undefined : providerOf.call(p, name)
      try {
        assert.deepEqual(await p.reconcile(), { machines: 2, snapshots: 0 })
        const row = (id: number): Json | undefined =>
          machines().find((entry) => entry.id === id)
        assert.equal(row(creating), undefined)
        assert.deepEqual(
          [row(pairing)?.state, row(pairing)?.error],
          [
            'retiring',
            'The master restarted while it booted; it was not destroyed: its VM host reports no VMs yet',
          ],
        )
        assert.match(
          pools().demand('linux-local')?.reason ?? '',
          /^The linux-local pool's VM host .* reports no VMs yet$/,
        )
        // Passes go by: nothing is dropped while the facts are away.
        await new Promise((resolve) => setTimeout(resolve, 1000))
        assert.equal(row(pairing)?.state, 'retiring')
        assert(fake.vms.has(pairingVm) && fake.vms.has(unknownVm))
      } finally {
        factless = false
        p.providerOf = providerOf
      }
      // Back: the stray is destroyed and the host reconciled.
      await c.until(
        () =>
          !fake.vms.has(pairingVm) &&
          !fake.vms.has(unknownVm) &&
          machines().every((entry) => entry.id !== pairing)
            ? true
            : undefined,
        20_000,
        'the host is reconciled once its facts are back',
      )
      assert.equal((await finish(await run())).status, 'succeeded')
    })

    it('U4.30 a pool whose image changes drops its snapshot of the old image and starts from the new one', async () => {
      offset += 10 * MINUTE + 1000
      // No machine of the old image is left to serve the run.
      await c.until(
        () => (machines().length === 0 ? true : undefined),
        20_000,
        'the pool is empty',
      )
      const ofUbuntu = (day: string): string => {
        const name = `${tag}-linux-local-2026-02-${day}t00-00-00-000z`
        fake.add({ name, snapshot: true, state: 'stopped' })
        pools()
          .db.prepare(
            'INSERT INTO cloud_snapshots(pool,account,provider_id,size_gb,version,image,created_at) VALUES(?,?,?,?,?,?,?)',
          )
          .run('linux-local', account, name, 20, version, 'ubuntu', 1)
        return name
      }
      const dropped = (name: string): boolean =>
        !fake.vms.has(name) &&
        !(pools().view().snapshots as Json[]).some(
          (row) => row.provider_id === name,
        )
      // Two things drop it, whichever comes first: a pass's sweep, and the
      // start of the pool's next machine. Each is seen on its own.
      const swept = ofUbuntu('02')
      await setPools({ image: 'debian' })
      const p = pools()
      try {
        const line = `Deleted the linux-local snapshot ${swept}: its pool now starts from debian`
        await c.until(
          () => (logs.includes(line) ? true : undefined),
          20_000,
          'a pass drops the snapshot',
        )
        assert(dropped(swept))
        // No sweep now: the next machine finds the old snapshot there.
        p.dropGoneSnapshots = async (): Promise<void> => undefined
        const found = ofUbuntu('03')
        assert.equal((await finish(await run())).status, 'succeeded')
        const made = fake.created.at(-1)!
        assert.deepEqual([made.from, made.image], [undefined, 'debian'])
        assert(dropped(found))
        assert(
          logs.includes(
            'Deleted the linux-local snapshot of ubuntu: the pool now starts from debian',
          ),
        )
      } finally {
        // The class's own again.
        delete p.dropGoneSnapshots
        await setPools()
      }
    })

    it('U4.25 a job’s setup goes to a Linux pool before a macOS pool listed first', async () => {
      await c.master.master!.settings.set(admin, 'cloud', {
        monthlyBudget: 0,
        pools: [
          {
            name: 'mac-local',
            type: 'mac-local',
            account,
            image: 'macos-tahoe-base',
            cpus: 2,
            memoryGb: 4,
            diskGb: 50,
          },
          {
            name: 'linux-local',
            type: 'linux-local',
            account,
            image: 'ubuntu',
            cpus: 2,
            memoryGb: 2,
            diskGb: 20,
          },
        ],
      })
      // U3.6: it asks that one pool, not every pool of its type.
      const p = pools() as unknown as {
        demandPool: (pool: { name: string }) => unknown
        setupDemand: () => string | undefined
      }
      const demandPool = p.demandPool
      const asked: string[] = []
      p.demandPool = (pool: { name: string }): unknown => {
        asked.push(pool.name)
        return { reason: 'Asked', serving: true }
      }
      try {
        assert.equal(p.setupDemand(), 'Asked')
      } finally {
        p.demandPool = demandPool
      }
      assert.deepEqual(asked, ['linux-local'])
      await setPools()
    })

    it('E10 a machine whose host restarted under a stage gives its place back: the cancelled run ends, and the waiting one starts on a new machine', async () => {
      const repo = c.repo('fixtures/hang')
      repo.commit({
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  m.stage('linux', { on: 'linux-local', run: work })
}
export async function work(ctx: Stage) { console.log('working'); await ctx.sh('sleep 300') }
`,
      })
      c.master.master!.saveProject(admin, 'hang', {
        repository: repo.url,
        rules: [{ pattern: '*', mode: 'request' }],
      })
      await setPools()
      const proof: string[] = []
      const say = (line: string): void => {
        proof.push(line)
      }
      const listed = async (): Promise<Json[]> => {
        const answer = await c.api('GET', '/api/v2/cloud/pools')
        const found = answer.json[0].machines as Json[]
        say('$ GET /api/v2/cloud/pools')
        say(
          `  ${found.map((m) => `machine ${m.id} ${m.state}`).join(', ')}; maxNodes ${answer.json[0].maxNodes}`,
        )
        return found
      }
      const stageOf = (id: string): Json =>
        (c.master.master!.run(id) as Json).stages.find(
          (entry: Json) => entry.name === 'linux',
        )
      const hung = await c.api('POST', '/api/v2/runs', {
        project: 'hang',
        branch: 'master',
      })
      assert.equal(hung.status, 202, hung.text)
      const first = hung.json.id as string
      await c.until(
        () => stageOf(first)?.status === 'running',
        60_000,
        'the first stage runs',
      )
      say('$ POST /api/v2/runs (first)\n  its stage runs on the pool’s machine')
      const before = await listed()
      const second = await run()
      const reason = await c.until(
        () =>
          /at its 1-machine limit/.test(String(stageOf(second)?.reason))
            ? String(stageOf(second).reason)
            : undefined,
        30_000,
        'the second stage waits at the limit',
      )
      say(`$ POST /api/v2/runs (second)\n  waits: ${reason}`)
      const row = machines().find((entry) => entry.state === 'ready')!
      // The host restarts: the VM is stopped and nothing starts it.
      await fake.stop(row.provider_id)
      await c.until(
        () => c.master.master!.registry.link(row.fingerprint) == null,
        20_000,
        'its link closes',
      )
      say(
        `$ qm stop ${row.provider_id}\n  the VM is off and its link is closed`,
      )
      const cancel = await c.api('POST', `/api/v2/runs/${first}/cancel`)
      assert.equal(cancel.status < 300, true, cancel.text)
      say(
        `$ POST /api/v2/runs/first/cancel\n  ${cancel.status}; the run is still ${(c.master.master!.run(first) as Json).status}`,
      )
      // Two minutes with no link, then two reads a minute apart. The clock
      // stops once the run has ended: the new machine may be done by then,
      // and a minute more would retire it as idle before it is looked for.
      for (let i = 0; i < 4; i++) {
        await new Promise((resolve) => setTimeout(resolve, 500))
        if ((c.master.master!.run(first) as Json).status === 'cancelled') break
        offset += 61_000
      }
      const ended = await finish(first)
      assert.equal(ended.status, 'cancelled')
      assert.equal(stageOf(first).status, 'cancelled')
      say(`# four minutes on\n$ GET /api/v2/runs/first\n  ${ended.status}`)
      const done = await finish(second)
      assert.equal(done.status, 'succeeded', JSON.stringify(done))
      const after = await listed()
      say(`$ GET /api/v2/runs/second\n  ${done.status}`)
      assert.notEqual(after[0]!.id, before[0]!.id)
      assert.equal(fake.vms.has(row.provider_id), false)
      assert.ok(
        logs.some((line) =>
          /Destroyed machine \d+: Its machine stopped/.test(line),
        ),
      )
      if (process.env.MASON_PROOF_DIR != null)
        writeFileSync(
          path.join(process.env.MASON_PROOF_DIR, 'stopped-machine-dropped.log'),
          proof.join('\n') + '\n',
        )
    })

    it('U4.9 a macOS pool makes Macs, and its first boot installs Mason as root and the worker for the account, also over an install in its home', async () => {
      await setPools({ image: 'macos-tahoe-base', memoryGb: 4, diskGb: 50 })
      assert.equal(pools().makesMacs('linux-local'), true)
      const userData = pools().macUserData(
        { repository: 'EdgeApp/mason', version: '2.5.0' },
        '{"secret":"s"}',
        1,
      )
      /** Runs the script in a home of its own, with stand-ins for what it calls. */
      const boot = (
        prepare: (home: string, opt: string) => void,
      ): { home: string; opt: string; calls: string[] } => {
        const home = mkdtempSync(
          path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'mac-'),
        )
        const opt = path.join(home, 'opt-mason')
        const bin = path.join(home, 'usr-local-bin')
        const log = path.join(home, 'calls')
        const tools = path.join(home, 'tools')
        mkdirSync(tools)
        mkdirSync(bin)
        const tool = (dir: string, name: string, body: string): void => {
          writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`, {
            mode: 0o755,
          })
        }
        // sudo runs the command and says so; the worker is loaded while the
        // file `loaded` is there, and stops a moment after its bootout.
        tool(
          tools,
          'sudo',
          `[ "$1" = -n ] || exit 9\nshift\necho "sudo $*" >> '${log}'\nexec "$@"`,
        )
        tool(
          tools,
          'launchctl',
          `case $1 in\n  print) [ -e '${home}/loaded' ] || exit 113; [ ! -e '${home}/stopping' ] || rm '${home}/loaded' ;;\n  bootout) touch '${home}/stopping' ;;\nesac`,
        )
        tool(tools, 'sleep', 'exit 0')
        // The installer it downloads: root's, so without --user.
        tool(
          home,
          'installer',
          `[ "$*" = '--version 2.5.0' ] || exit 8\nmkdir -p '${opt}/2.5.0/bin'\ntouch '${opt}/2.5.0/bin/mason'\nchmod 755 '${opt}/2.5.0/bin/mason'\nln -sfn 2.5.0 '${opt}/current'`,
        )
        tool(
          tools,
          'curl',
          `echo curl >> '${log}'\nwhile [ "$1" != -o ]; do shift; done\ncp '${home}/installer' "$2"`,
        )
        tool(bin, 'mason', `[ ! -e '${home}/loaded' ] && cat "$4" >> '${log}'`)
        prepare(home, opt)
        const result = spawnSync(
          '/bin/bash',
          [
            '-c',
            userData
              .replaceAll('/opt/mason', opt)
              .replaceAll('/usr/local/bin', bin),
          ],
          {
            env: { HOME: home, PATH: `${tools}:/usr/bin:/bin` },
            encoding: 'utf8',
          },
        )
        assert.equal(result.status, 0, result.stdout + result.stderr)
        assert.equal(readlinkSync(path.join(opt, 'current')), '2.5.0')
        assert.equal(statSync(path.join(home, '.mason')).mode & 0o777, 0o700)
        return {
          home,
          opt,
          calls: readFileSync(log, 'utf8')
            .replaceAll(home, '~')
            .trim()
            .split('\n'),
        }
      }
      const clean = 'sudo rm -rf ~/.mason/app'
      const install = ['curl', 'sudo bash ~/mason-install.sh --version 2.5.0']
      const worker = [
        'sudo ~/usr-local-bin/mason worker --install --pairing-file ~/mason-pairing.json --link-port 9310 --listen 0.0.0.0 --slots 1',
        '{"secret":"s"}',
      ]
      const stop = `sudo launchctl bootout gui/${process.getuid!()}/app.mason.worker`
      // The base image, with nothing of Mason's.
      const fresh = boot(() => undefined)
      assert.deepEqual(fresh.calls, [clean, ...install, ...worker])
      // The pool's snapshot, with this release: the worker it retired with is
      // stopped, and gone from launchd, before the new one is installed.
      const same = boot((home, opt) => {
        writeFileSync(path.join(home, 'loaded'), '')
        mkdirSync(path.join(opt, '2.5.0/bin'), { recursive: true })
        writeFileSync(path.join(opt, '2.5.0/bin/mason'), '', { mode: 0o755 })
        symlinkSync('2.5.0', path.join(opt, 'current'))
      })
      assert.deepEqual(same.calls, [stop, clean, ...worker])
      // A snapshot made by Mason 2.17 or earlier, installed in the home.
      const older = boot((home) => {
        writeFileSync(path.join(home, 'loaded'), '')
        const app = path.join(home, '.mason/app')
        mkdirSync(path.join(app, '2.5.0/bin'), { recursive: true })
        writeFileSync(path.join(app, '2.5.0/bin/mason'), '', { mode: 0o755 })
        symlinkSync('2.5.0', path.join(app, 'current'))
        writeFileSync(path.join(home, '.mason/data'), 'kept')
        const links = path.join(home, '.local/bin')
        mkdirSync(links, { recursive: true })
        for (const name of ['mason', 'masond'])
          symlinkSync(`${app}/current/bin/${name}`, path.join(links, name))
        writeFileSync(path.join(links, 'other'), 'kept')
      })
      assert.deepEqual(older.calls, [stop, clean, ...install, ...worker])
      assert.deepEqual(readdirSync(path.join(older.home, '.mason')), ['data'])
      assert.deepEqual(readdirSync(path.join(older.home, '.local/bin')), [
        'other',
      ])
      await c.master.master!.settings.set(admin, 'cloud', {
        monthlyBudget: 0,
        pools: [],
      })
    })

    it('an idle machine of the earlier role makes room in its host’s lane, both ways', async () => {
      const { nodeDevices } = c.master.master!
      const pushApplied = nodeDevices.pushApplied
      nodeDevices.pushApplied = async (): Promise<boolean> =>
        await Promise.resolve(true)
      try {
        await setPools({ ttlMinutes: 1440 })
        assert.equal((await finish(await run())).status, 'succeeded')
        const build = machines().find((row) => row.state === 'ready')!
        await setPools({ ttlMinutes: 1440, browsers: { generic: 1 } })
        const web = await c.until(
          () => {
            // What the lease hook asks each time it counts its waiters.
            pools().browserDemand(
              { generic: { waiting: 1, paidWaiting: 0 } },
              () => false,
            )
            assert(machines().length <= 1, 'past the maximum of 1')
            return machines().find(
              (row) => row.browsers === 1 && row.state === 'ready',
            )
          },
          60_000,
          'a browser machine',
        )
        assert.notEqual(web.id, build.id)
        await setPools({ ttlMinutes: 1440 })
        assert.equal((await finish(await run())).status, 'succeeded')
        assert.deepEqual(
          machines().map((row) => [row.browsers, row.id > web.id]),
          [[0, true]],
        )
      } finally {
        nodeDevices.pushApplied = pushApplied
        await c.master.master!.settings.set(admin, 'cloud', {
          monthlyBudget: 0,
          pools: [],
        })
        await c.until(
          () => machines().length === 0,
          60_000,
          'its machines to retire',
        )
      }
    })
  })
})
