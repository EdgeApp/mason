import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, afterEach, before, describe, it } from 'mocha'
import { createCertificate, certificateHash } from '../../node/certificate.js'
import { loadIdentity } from '../../node/identity.js'
import { startNode } from '../../node/serve.js'
import { cluster, type Cluster } from '../../test/cluster.js'
import { FakeCloud } from '../../test/fakeCloud.js'
import { quietMac } from '../../test/fakeMac.js'
import {
  DigitalOcean,
  MachineFailed,
  ProviderError,
  type CloudProvider,
} from './digitalocean.js'
import {
  ALLOW_CHROMIUM_USERNS,
  cloudArea,
  INSTALL_BROWSER_LIBS,
  INSTALL_GIT,
  isBrowserPool,
  Pools,
  probeRuledOut,
  PROJECT_TIME_SQL,
  providerLabel,
  refusalBackoff,
  testerSettings,
  type CloudSetting,
  type DrainAnswer,
  type LiveMachines,
  type PoolAnswer,
  type PoolEvent,
  type PoolSetting,
  type PoolsOptions,
  type VmHostLookup,
} from './pools.js'
import { probeWarnings } from '../nodeBrowsers.js'
import {
  asPool,
  asPoolRequest,
  asPools,
  asPoolSaveAnswer,
  type PoolRequest,
} from '../../shared/api/nodes.js'
import {
  asLeaseWait,
  asLeaseWaitAnswer,
  asNodeBrowsersView,
  BROWSER_SETS,
  leaseWaitPath,
  type BrowserProbe,
  type BrowserSet,
} from '../../shared/api/testDevices.js'
import type { VmHostFacts } from '../../shared/api/vmHosts.js'
import { FakeVmHost } from '../../test/fakeVmHost.js'
import type { RemoteVmHost } from '../vmhosts.js'
import {
  unitPools,
  type UnitPool,
  type UnitPools,
} from '../../test/unitPools.js'
import type { NodeSelector } from '../../../types/mason/index.js'
import { poolCap } from './poolCap.js'
import { DatabaseSync } from 'node:sqlite'
import { LinkError } from '../../link/link.js'
import { MasterDatabase } from '../database.js'
import { budgetSpent, CloudSpend, monthEnd } from '../machines/spend.js'
import { spendReport } from '../machines/spendReport.js'
import { pinnedFetch } from '../../node/pinnedFetch.js'
import { MASTER_SESSION_COOKIE } from '../auth.js'
import { poolInput } from '../cloudApi.js'
import { version } from '../../version.js'
import { IN_PROCESS } from '../nodes.js'
import {
  deviceFarmMaster,
  until,
  type DeviceFarmMaster,
} from '../../test/deviceFarmMaster.js'
import { fakeCloudPushes } from '../../test/fakeEngine.js'
import { inventoryPlatform } from '../updates.js'
import { BrowserPools, type BrowserPoolsEngine } from '../browserPools.js'
import { walkOn } from '../scheduler.js'

// API responses are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'cloud-'))
const admin = { role: 'admin' as const, label: 'paul' }
const TOKEN = 'dop_v1_' + 'f'.repeat(40)
const MINUTE = 60_000
/** A master's short id, as it names its cloud resources. */
const idOf = (fingerprint: string): string =>
  createHash('sha256').update(fingerprint).digest('hex').slice(0, 10)

describe('Cloud node pools', function () {
  this.timeout(120_000)
  let c: Cluster
  let cloud: FakeCloud
  let offset = 0
  let address = '203.0.113.7'
  /** Every key the DigitalOcean provider factory was handed. */
  const tokens: string[] = []
  // The master's own GitHub release, which new machines install, and its assets.
  const releaseAssets = async (): Promise<string[]> => [
    `mason-${version}-linux-x64.tar.gz`,
    'install.sh',
  ]
  let assets: () => Promise<string[]> = releaseAssets
  let gitHub: { repository: string; version: string } | undefined = {
    repository: 'EdgeApp/mason',
    version,
  }
  const pool = (
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    name: 'linux-cloud',
    type: 'linux-cloud',
    provider: 'digitalocean' as const,
    account: 'do',
    region: 'nyc3',
    size: 's-1vcpu-1gb',
    image: 'ubuntu-24-04-x64',
    maxNodes: 1,
    slots: 1,
    ttlMinutes: 5,
    ...extra,
  })

  before(async () => {
    const dir = root()
    cloud = new FakeCloud(dir)
    // The master's own worker runs setups; stages on linux-cloud need the pool.
    c = await cluster(path.join(dir, 'cluster'), {
      workers: [],
      coWorker: true,
      masterOptions: {
        now: () => Date.now() + offset,
        cloudHosts: { provider: () => cloud },
        cloud: {
          provider: (token: string) => {
            tokens.push(token)
            return cloud
          },
          publicAddress: async () => address,
          releaseAssets: async () => await assets(),
          github: () => gitHub,
          tickMs: 200,
          pairTimeoutMs: 20_000,
          log: (line: string) => {
            if (process.env.MASON_CLOUD_LOG != null) console.error(line)
          },
        },
      },
    })
    const master = c.master.master!
    await master.settings.set(admin, 'host', {
      origin: 'https://builds.example.test',
    })
    // A stored release for machines to install.
    const release = path.join(dir, 'release')
    mkdirSync(release)
    const files: Record<string, string> = {
      'install.sh': '#!/bin/bash\n',
      'mason-0.3.0-linux-x64.tar.gz': 'tarball',
    }
    for (const [name, text] of Object.entries(files))
      writeFileSync(path.join(release, name), text)
    writeFileSync(
      path.join(release, 'SHA256SUMS'),
      Object.entries(files)
        .map(
          ([name, text]) =>
            `${createHash('sha256').update(text).digest('hex')}  ${name}`,
        )
        .join('\n') + '\n',
    )
    await master.releases.add(release)
    master.releases.setCurrent('0.3.0')
    const repo = c.repo('fixtures/cloud')
    repo.commit({
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  m.stage('linux', { on: 'linux-cloud', run: work, workspace: 'reuse' })
}
export async function work(ctx: Stage) {
  const { existsSync, writeFileSync } = await import('node:fs')
  const seen = existsSync('marker')
  writeFileSync('marker', 'x')
  return { node: ctx.node.name, seen }
}
`,
    })
    repo.commit({ 'other.txt': 'x' }, 'other')
    master.saveProject(admin, 'cloud', {
      repository: repo.url,
      rules: [{ pattern: '*', mode: 'request' }],
    })
  })
  after(async () => {
    await c?.close()
    await cloud?.close()
  })

  const run = async (branch = 'master'): Promise<string> => {
    const created = await c.api('POST', '/api/v2/runs', {
      project: 'cloud',
      branch,
    })
    assert.equal(created.status, 202, created.text)
    return created.json.id as string
  }
  const finish = async (id: string, ms = 60_000): Promise<Json> =>
    await c.until(
      () => {
        const value = c.master.master!.run(id) as Json
        return ['succeeded', 'failed', 'cancelled'].includes(value.status)
          ? value
          : undefined
      },
      ms,
      `run ${id}`,
    )
  const stage = (value: Json): Json =>
    value.stages.find((entry: Json) => entry.name === 'linux')
  const machines = (): Json[] => c.master.master!.pools.machines()
  /** The snapshot an earlier test's retirement left, for the tests that start from it. */
  const poolSnapshot = (): Json => {
    const snapshots = c.master.master!.pools.view().snapshots as Json[]
    assert(snapshots.length > 0, 'the previous test left no pool snapshot')
    return snapshots[0]
  }
  /** Waits, and on a timeout shows the machines and runs. */
  const wait = async <T>(
    check: () => T | undefined | false,
    ms: number,
    label: string,
  ): Promise<T> =>
    await c.until(check, ms, label).catch((error: Error) => {
      const runs = (
        c.master.master!.runs({ project: 'cloud', limit: 5 }) as Json[]
      ).map((entry: Json) => {
        const full = c.master.master!.run(entry.id) as Json
        return {
          status: full.status,
          stages: full.stages.map((one: Json) => [
            one.name,
            one.status,
            one.reason,
          ]),
        }
      })
      throw new Error(
        `${error.message}\nmachines ${JSON.stringify(machines())}\nruns ${JSON.stringify(runs)}`,
      )
    })

  it('U11.1/U3.1 validates pools against cloud accounts and keeps the provider key on the master', async () => {
    const settings = c.master.master!.settings
    await assert.rejects(
      settings.set(admin, 'cloud', { pools: [pool()] }),
      /no cloud account named do/,
    )
    await settings.set(admin, 'cloudAccounts', {
      accounts: [
        {
          id: 'do',
          name: 'DigitalOcean',
          provider: 'digitalocean',
          key: TOKEN,
        },
        {
          id: 'mac',
          name: 'NoMac',
          provider: 'nomac',
          key: 'nmk_' + 'a'.repeat(40),
        },
      ],
    })
    await assert.rejects(
      settings.set(admin, 'cloud', { pools: [pool({ account: undefined })] }),
      /pool.account names a cloud account/,
    )
    // A NoMac account's pool takes NoMac's one profile, whatever it is given.
    const mac = await settings.set(admin, 'cloud', {
      pools: [pool({ account: 'mac', region: 'x', size: 'y' })],
    })
    assert.deepEqual(
      (mac.pools as Json[]).map((entry) => [
        entry.provider,
        entry.region,
        entry.size,
        entry.image,
      ]),
      [['nomac', 'nomac', 'standard', 'macos']],
    )
    await assert.rejects(
      settings.set(admin, 'cloud', { pools: [pool({ maxNodes: 0 })] }),
      /maxNodes/,
    )
    await assert.rejects(
      settings.set(admin, 'cloud', { pools: [pool({ provider: 'aws' })] }),
      /digitalocean/,
    )
    await assert.rejects(
      settings.set(admin, 'cloud', { pools: [pool(), pool()] }),
      /twice/,
    )
    await assert.rejects(
      settings.set(admin, 'cloud', { token: TOKEN, pools: [] }),
      /cloud accounts now/,
    )
    await settings.set(admin, 'cloud', { monthlyBudget: 200, pools: [pool()] })
    const shown = settings.get(admin, 'cloud') as Json
    assert.equal(shown.token, undefined)
    assert.equal(shown.pools[0].account, 'do')
    // The account a pool uses cannot be removed.
    await assert.rejects(
      settings.set(admin, 'cloudAccounts', {
        accounts: [
          { id: 'mac', name: 'NoMac', provider: 'nomac', key: { keep: true } },
        ],
      }),
      /Account do is used by pool linux-cloud/,
    )
    const db = c.master.master!.database.db
    const logged = JSON.stringify(db.prepare('SELECT * FROM change_log').all())
    assert(!logged.includes(TOKEN))
    assert(!JSON.stringify(c.master.master!.changes.snapshot()).includes(TOKEN))
    assert(
      !JSON.stringify(settings.get(admin, 'cloudAccounts')).includes(TOKEN),
    )
  })

  it('M9 defaults a pool’s type and labels by its target, keeping given ones', () => {
    const area = cloudArea(
      () => [
        {
          id: 'do',
          name: 'DigitalOcean',
          provider: 'digitalocean',
          key: 'dop_v1_' + 'a'.repeat(64),
        } as never,
      ],
      (fingerprint) =>
        fingerprint === 'mac-fp'
          ? {
              name: 'mac',
              facts: {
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
                ],
              },
            }
          : undefined,
    )
    const made = (pool: Record<string, unknown>): CloudSetting['pools'][0] =>
      (
        area.validate({ pools: [pool] }, undefined, {
          actor: admin,
          now: 0,
        }) as unknown as CloudSetting
      ).pools[0]!
    const cloud = {
      name: 'linux-cloud',
      account: 'do',
      region: 'sfo3',
      size: 's-1vcpu-1gb',
      image: 'ubuntu-24-04-x64',
    }
    const host = {
      name: 'linux-local',
      account: 'host:mac-fp',
      image: 'ubuntu',
    }
    const read = (pool: CloudSetting['pools'][0]): unknown => [
      pool.type,
      pool.labels,
    ]
    assert.deepEqual(read(made(cloud)), ['cloud', ['builder']])
    assert.deepEqual(read(made(host)), ['on-prem', ['builder', 'setup']])
    // Given ones are kept, an empty list included; a given type is checked.
    assert.deepEqual(
      read(made({ ...cloud, type: 'linux', labels: ['setup'] })),
      ['linux', ['setup']],
    )
    assert.deepEqual(read(made({ ...host, type: 'mac-linux', labels: [] })), [
      'mac-linux',
      [],
    ])
    assert.throws(() => made({ ...cloud, type: 'Not A Slug' }), /pool.type/)
    // A pool that exists keeps its type and labels when an edit leaves them out.
    const edited = (
      pool: Record<string, unknown>,
      stored: CloudSetting['pools'][0],
    ): CloudSetting['pools'][0] =>
      (
        area.validate(
          { pools: [pool] },
          { pools: [stored] },
          {
            actor: admin,
            now: 0,
          },
        ) as unknown as CloudSetting
      ).pools[0]!
    assert.deepEqual(
      read(
        edited(
          { ...cloud, size: 's-2vcpu-2gb' },
          made({ ...cloud, type: 'linux', labels: ['setup'] }),
        ),
      ),
      ['linux', ['setup']],
    )
    assert.deepEqual(
      read(edited(host, made({ ...host, type: 'mac-linux', labels: [] }))),
      ['mac-linux', []],
    )
    // Another pool's settings are not its own: a new name takes the defaults.
    assert.deepEqual(
      read(
        edited(
          { ...cloud, name: 'linux-cloud-2' },
          made({ ...cloud, type: 'linux', labels: ['setup'] }),
        ),
      ),
      ['cloud', ['builder']],
    )
  })

  it('U11.2/U11.3 makes one machine per demand up to maxNodes and pairs it by the master’s certificate and secret', async () => {
    // Two branches, so the runs do not queue behind each other; a slow boot
    // keeps the first machine pairing while the second stage asks for one.
    cloud.bootDelayMs = 3000
    const [first, second] = [await run(), await run('other')]
    await wait(() => machines().length === 1, 10_000, 'a machine').catch(
      (error: Error) => {
        throw new Error(
          `${error.message}\n${JSON.stringify(c.master.master!.run(first))}\n${c.master.master!.scheduler.logs(first) ?? ''}`,
        )
      },
    )
    const spec = cloud.created[0]!
    const id = idOf(c.master.identity.fingerprint)
    assert.deepEqual(spec.tags, [
      'mason-pool',
      `mason-pool-${id}`,
      `mason-pool-${id}-linux-cloud`,
    ])
    assert.equal(spec.image, 'ubuntu-24-04-x64')
    assert.match(
      spec.userData,
      new RegExp(
        `curl -fsSL https://github.com/EdgeApp/mason/releases/latest/download/install.sh -o /root/mason-install.sh\n  bash /root/mason-install.sh --version ${version.replaceAll('.', '\\.')}\n`,
      ),
    )
    assert(!spec.userData.includes('builds.example.test'))
    // git first: a stage's checkout needs it, and some images lack it.
    assert(
      spec.userData.startsWith(
        `#!/bin/bash\nset -euo pipefail\n${INSTALL_GIT}\n`,
      ),
    )
    assert.match(
      spec.userData,
      /mason worker --install --pairing-file \/root\/mason-pairing\.json --link-port 9310 --listen 0\.0\.0\.0 --slots 1/,
    )
    assert.match(
      spec.userData,
      new RegExp(`# Mason ${version.replaceAll('.', '\\.')}`),
    )
    const pairing = FakeCloud.pairing(spec.userData)
    // Only one machine while the first boots, though two stages want one.
    const waiting = await wait(
      () => {
        const value = c.master.master!.run(second) as Json
        return stage(value)?.reason != null ? stage(value) : undefined
      },
      10_000,
      'the waiting reason',
    )
    assert.match(
      waiting.reason,
      /Waiting for a linux-cloud machine to start|at its 1-machine limit/,
    )
    cloud.bootDelayMs = 0
    const done = await finish(first)
    assert.equal(
      done.status,
      'succeeded',
      c.master.master!.scheduler.logs(first),
    )
    const machine = machines()[0]
    assert.equal(machine.state, 'ready')
    // A run names the droplet by its provider too; a node of no pool keeps its name.
    const registry = c.master.master!.registry
    assert.equal(
      c.master.master!.nodeLabel(machine.fingerprint),
      `DO: ${registry.get(machine.fingerprint)!.name}`,
    )
    const other = registry
      .list()
      .find((node) => node.fingerprint !== machine.fingerprint)
    if (other != null)
      assert.equal(c.master.master!.nodeLabel(other.fingerprint), other.name)
    assert.equal(c.master.master!.nodeLabel('mldsa65:none'), undefined)
    assert.equal(providerLabel('i-0abc', 'aws'), 'AWS: i-0abc')
    assert.equal(providerLabel('box', 'elsewhere'), 'box')
    assert.equal(providerLabel('box'), 'box')
    const stored = c.master
      .master!.database.db.prepare(
        'SELECT certificate_hash FROM nodes WHERE fingerprint=?',
      )
      .get(machine.fingerprint) as Json
    assert.equal(stored.certificate_hash, certificateHash(pairing.cert))
    // The recorded fingerprint is the machine's own new key, and the pairing file is gone.
    const fake = [...cloud.machines.values()][0]!
    assert.equal(fake.node!.identity.fingerprint, machine.fingerprint)
    assert(!existsSync(path.join(fake.dir, 'data', 'pairing-file.json')))
    const later = await finish(second)
    assert.equal(later.status, 'succeeded')
    assert.equal(cloud.created.length, 1, 'still one machine')
    // The same machine took both stages and kept its workspace.
    assert.equal(stage(later).output.node, stage(done).output.node)
    assert.equal(stage(later).output.seen, true)
    // A droplet has no console to share: 409, as for a machine without one.
    const vnc = await c.api('GET', `/api/v2/vnc/linux-cloud/${machine.id}`)
    assert.deepEqual(
      [vnc.status, vnc.json.error],
      [409, "The linux-cloud pool's machines have no screen to share"],
    )
  })

  it('installs git on a first boot from apt-get or dnf only when the image lacks it', () => {
    const bin = mkdtempSync(path.join(os.tmpdir(), 'mason-git-'))
    const calls = path.join(bin, 'calls')
    const tool = (name: string): void => {
      writeFileSync(
        path.join(bin, name),
        `#!/bin/sh\necho "${name} $*" >> ${calls}\n`,
      )
      chmodSync(path.join(bin, name), 0o755)
    }
    const boot = (): string => {
      writeFileSync(calls, '')
      const done = spawnSync('/bin/bash', ['-c', INSTALL_GIT], {
        env: { PATH: bin },
        encoding: 'utf8',
      })
      assert.equal(done.status, 0, done.stderr)
      return readFileSync(calls, 'utf8')
    }
    tool('dnf')
    assert.equal(boot(), 'dnf install -y -q git\n')
    tool('apt-get')
    assert.equal(boot(), 'apt-get update -q\napt-get install -y -q git\n')
    tool('git')
    assert.equal(boot(), '')
  })

  it('U11.3 refuses an endpoint with another certificate, a missing secret and a reused one', async () => {
    const registry = c.master.master!.registry
    const dir = root()
    const other = await startNode(
      {
        role: 'worker',
        data: path.join(dir, 'other'),
        port: 0,
        linkPort: 0,
        listen: '127.0.0.1',
        heartbeatMs: 0,
        workerOptions: { systemRun: quietMac() },
      },
      () => undefined,
    )
    try {
      const made = createCertificate(['x'])
      await assert.rejects(
        registry.addMachine(
          `127.0.0.1:${other.link!.port}`,
          certificateHash(made.cert),
          's'.repeat(43),
        ),
      )
      // Its own certificate but no pairing file: no secret to prove.
      await assert.rejects(
        registry.addMachine(
          `127.0.0.1:${other.link!.port}`,
          other.identity.certificateHash,
          's'.repeat(43),
        ),
      )
      assert.equal(registry.get(other.identity.fingerprint), undefined)
    } finally {
      await other.close()
    }
    // A paired machine's secret is spent.
    const machine = machines()[0]
    const spec = cloud.created[0]!
    const fake = [...cloud.machines.values()][0]!
    await assert.rejects(
      registry.addMachine(
        `127.0.0.1:${fake.port!}`,
        certificateHash(FakeCloud.pairing(spec.userData).cert),
        FakeCloud.pairing(spec.userData).secret,
      ),
    )
    assert.equal(machines()[0].fingerprint, machine.fingerprint)
    // Even a valid pairing of a node the master knows is not a new machine.
    const known = loadIdentity(path.join(fake.dir, 'data'))
    assert.equal(known.fingerprint, machine.fingerprint)
  })

  it('U11.4 retires an idle machine: scrubbed, powered off, snapshotted, destroyed; the firewall follows the master and opens the mesh port to all', async () => {
    await wait(() => cloud.firewalls.length > 0, 5_000, 'the firewall')
    const id = idOf(c.master.identity.fingerprint)
    assert.deepEqual(cloud.firewalls.slice(-2), [
      {
        name: `mason-pools-${id}`,
        port: 9310,
        sources: ['203.0.113.7'],
        tag: `mason-pool-${id}`,
      },
      {
        name: `mason-pools-${id}`,
        port: 9330,
        sources: ['0.0.0.0/0', '::/0'],
        tag: `mason-pool-${id}`,
      },
    ])
    address = '198.51.100.9'
    await wait(
      () => cloud.firewalls.at(-2)?.sources[0] === '198.51.100.9',
      5_000,
      'the firewall update',
    )
    const [machine] = machines()
    const fake = [...cloud.machines.values()][0]!
    offset += 6 * MINUTE
    await wait(() => machines().length === 0, 15_000, 'the retirement')
    for (const name of [
      'identity.key',
      'tls.crt',
      'pairing.json',
      'master.json',
      'checkouts',
    ])
      assert(!existsSync(path.join(fake.dir, 'data', name)), `${name} remains`)
    assert.equal(c.master.master!.registry.get(machine.fingerprint), undefined)
    assert.deepEqual(cloud.deleted, [fake.id])
    const snapshots = c.master.master!.pools.view().snapshots as Json[]
    assert.equal(snapshots.length, 1)
    assert(cloud.snapshotList.has(snapshots[0].provider_id))
  })

  it('U11.8 starts the next machine from the snapshot with a fresh identity, and a failed snapshot keeps the previous one', async () => {
    const before = (c.master.master!.pools.view().snapshots as Json[])[0]
    const id = await run()
    await wait(
      () => machines()[0]?.state === 'ready',
      20_000,
      'a machine from the snapshot',
    )
    assert.equal(cloud.created.at(-1)!.image, before.provider_id)
    const first = machines()[0].fingerprint
    assert.equal((await finish(id)).status, 'succeeded')
    // Retiring it replaces the snapshot.
    offset += 6 * MINUTE
    await wait(() => machines().length === 0, 15_000, 'the second retirement')
    const replaced = (c.master.master!.pools.view().snapshots as Json[])[0]
    assert.notEqual(replaced.provider_id, before.provider_id)
    assert(!cloud.snapshotList.has(before.provider_id))
    // From that snapshot again: a different key, though the image is the same.
    const again = await run()
    await wait(
      () => machines()[0]?.state === 'ready',
      20_000,
      'another machine',
    )
    assert.notEqual(machines()[0].fingerprint, first)
    assert.equal((await finish(again)).status, 'succeeded')
    cloud.failSnapshot = true
    offset += 6 * MINUTE
    await wait(
      () => machines().length === 0,
      15_000,
      'a retirement whose snapshot fails',
    )
    cloud.failSnapshot = false
    assert.equal(
      (c.master.master!.pools.view().snapshots as Json[])[0].provider_id,
      replaced.provider_id,
    )
    // The snapshot vanished at the provider: the record is dropped and the base image used.
    cloud.snapshotList.delete(replaced.provider_id)
    const fallback = await run()
    await wait(
      () => machines()[0]?.state === 'ready',
      20_000,
      'a machine from the base image',
    ).catch((error: Error) => {
      throw new Error(
        `${error.message}\n${JSON.stringify(c.master.master!.run(fallback))}\n${JSON.stringify(machines())}`,
      )
    })
    assert.equal(cloud.created.at(-1)!.image, 'ubuntu-24-04-x64')
    assert.equal((c.master.master!.pools.view().snapshots as Json[]).length, 0)
    assert.equal((await finish(fallback)).status, 'succeeded')
    // Records survive a master restart.
    const kept = machines()[0]
    await c.restartMaster()
    assert.equal(
      c.master.master!.pools.machines()[0]!.fingerprint,
      kept.fingerprint,
    )
    // Retiring scrubs over the machine's link, and only a scrubbed machine is
    // snapshotted; the next tests start from that snapshot.
    await wait(
      () => c.master.master!.registry.link(kept.fingerprint) != null,
      15_000,
      "the machine's link after the restart",
    )
    offset += 6 * MINUTE
    await wait(
      () =>
        c.master.master!.pools.machines().length === 0 &&
        (c.master.master!.pools.view().snapshots as Json[]).length === 1,
      15_000,
      'retired and snapshotted after restart',
    )
  })

  it('U11.8 drops a snapshot that never pairs and builds from the base image', async () => {
    const snapshot = poolSnapshot()
    cloud.broken.add(snapshot.provider_id)
    const id = await run()
    await wait(
      () => cloud.created.at(-1)!.image === snapshot.provider_id,
      10_000,
      'a machine from the broken snapshot',
    )
    offset += 21_000
    await wait(
      () =>
        cloud.created.at(-1)!.image === 'ubuntu-24-04-x64' &&
        machines()[0]?.state === 'ready',
      30_000,
      'the base image',
    )
    assert(!cloud.snapshotList.has(snapshot.provider_id))
    assert.equal((await finish(id)).status, 'succeeded')
    offset += 6 * MINUTE
    await wait(() => machines().length === 0, 15_000, 'retired')
  })

  it('U11.4 a pool machine is not removed from the Nodes page, and one whose node was removed anyway is still destroyed when retired', async () => {
    const id = await run()
    await wait(() => machines()[0]?.state === 'ready', 30_000, 'a machine')
    assert.equal((await finish(id)).status, 'succeeded')
    const machine = machines()[0]
    const listed = (await c.api('GET', '/api/v2/nodes')).json.find(
      (node: Json) => node.fingerprint === machine.fingerprint,
    )
    assert.equal(listed.managedBy, 'pool')
    const refused = await c.api(
      'DELETE',
      `/api/v2/nodes/${encodeURIComponent(machine.fingerprint)}`,
    )
    assert.equal(refused.status, 409, refused.text)
    assert.match(refused.json.error, /removed by its pool when it retires it/)
    assert.notEqual(
      c.master.master!.registry.get(machine.fingerprint),
      undefined,
    )
    // Nor is the master's own worker.
    const own = c.master
      .master!.registry.list()
      .find((node) => node.host === IN_PROCESS)!
    assert.equal(
      (await c.api('GET', '/api/v2/nodes')).json.find(
        (node: Json) => node.fingerprint === own.fingerprint,
      ).managedBy,
      'master',
    )
    const kept = await c.api(
      'DELETE',
      `/api/v2/nodes/${encodeURIComponent(own.fingerprint)}`,
    )
    assert.equal(kept.status, 409, kept.text)
    assert.match(kept.json.error, /master’s own worker/)
    // Removed by the control socket (mason nodes remove), the pool still retires it.
    c.master.master!.registry.remove(machine.fingerprint)
    const deleted = cloud.deleted.length
    offset += 6 * MINUTE
    await wait(() => machines().length === 0, 15_000, 'the retirement')
    assert.equal(cloud.deleted.length, deleted + 1)
    assert.equal(cloud.deleted.at(-1), machine.provider_id)
  })

  it('U11.5 deletes its own tagged machines and snapshots it has no record of, keeping its own and other masters’', async () => {
    const id = idOf(c.master.identity.fingerprint)
    const stray = await cloud
      .create({
        name: 'stray',
        region: 'nyc3',
        size: 's',
        image: 'x',
        tags: ['mason-pool', `mason-pool-${id}`],
        userData: "<<'MASON_PAIRING'\n{}\nMASON_PAIRING",
      })
      .catch(() => undefined)
    void stray
    // Another master's pool machine in the same account.
    const theirs = await cloud
      .create({
        name: 'theirs',
        region: 'nyc3',
        size: 's',
        image: 'x',
        tags: ['mason-pool', 'mason-pool-0123456789'],
        userData: "<<'MASON_PAIRING'\n{}\nMASON_PAIRING",
      })
      .catch(() => undefined)
    const other = await cloud
      .create({
        name: 'mine',
        region: 'nyc3',
        size: 's',
        image: 'x',
        tags: ['other'],
        userData: '',
      })
      .catch(() => undefined)
    cloud.snapshotList.set('snap-stray', {
      id: 'snap-stray',
      name: `mason-pool-${id}-old`,
      sizeGb: 10,
      createdAt: 0,
      from: 'x',
    })
    cloud.snapshotList.set('snap-user', {
      id: 'snap-user',
      name: 'my-backup',
      sizeGb: 10,
      createdAt: 0,
      from: 'x',
    })
    // Another master's snapshot, one from before snapshots named their
    // master, and this master's snapshot of a test machine.
    for (const [key, name] of [
      ['snap-theirs', 'mason-pool-0123456789-android-2026'],
      ['snap-legacy', 'mason-pool-android-2026'],
      ['snap-tm', `mason-tm-${id}-ts-aaaaaaaaaa`],
    ] as const)
      cloud.snapshotList.set(key, {
        id: key,
        name,
        sizeGb: 10,
        createdAt: 0,
        from: 'x',
      })
    const own = poolSnapshot()
    const result = await c.master.master!.pools.reconcile()
    assert.deepEqual(result, { machines: 1, snapshots: 1 })
    assert(!cloud.snapshotList.has('snap-stray'))
    assert(cloud.snapshotList.has('snap-user'))
    assert(cloud.snapshotList.has(own.provider_id))
    assert(other == null || cloud.machines.has(other.id))
    assert(theirs == null || cloud.machines.has(theirs.id))
    assert(cloud.snapshotList.has('snap-theirs'))
    assert(cloud.snapshotList.has('snap-legacy'))
    assert(cloud.snapshotList.has('snap-tm'))
  })

  it('U11.6 a provider failure fails only the placement, with the reason, and retries later', async () => {
    cloud.failCreate = 'quota'
    const id = await run()
    const waiting = await wait(
      () => {
        const value = c.master.master!.run(id) as Json
        return /quota/.test(stage(value)?.reason ?? '')
          ? stage(value)
          : undefined
      },
      10_000,
      'the quota reason',
    )
    assert.equal(waiting.status, 'queued')
    cloud.failCreate = undefined
    offset += 61_000
    assert.equal((await finish(id)).status, 'succeeded')
    offset += 6 * MINUTE
    await wait(() => machines().length === 0, 15_000, 'retired')
    assert(new ProviderError('x', 'rate').kind === 'rate')
  })

  it('U11.6 a machine the provider fails after accepting it is dropped, and the pool waits five minutes when it had none to spare', async () => {
    cloud.failMachines = 'capacity'
    const before = cloud.created.length
    const id = await run()
    const waiting = await wait(
      () => {
        const value = c.master.master!.run(id) as Json
        return /failed to start/.test(stage(value)?.reason ?? '')
          ? stage(value)
          : undefined
      },
      10_000,
      'the failed machine’s reason',
    )
    assert.match(
      waiting.reason,
      /The last linux-cloud machine failed to start: Fake machine \S+ failed/,
    )
    assert.equal(waiting.status, 'queued')
    // Dropped at once, not polled until the pairing timeout.
    await wait(() => machines().length === 0, 10_000, 'the failed machine gone')
    assert.equal(cloud.created.length, before + 1)
    // A minute on, no machine: it had none to spare.
    cloud.failMachines = undefined
    offset += 61_000
    await new Promise((resolve) => setTimeout(resolve, 1000))
    assert.equal(cloud.created.length, before + 1)
    offset += 5 * MINUTE
    assert.equal((await finish(id)).status, 'succeeded')
    assert.equal(cloud.created.length, before + 2)
    offset += 6 * MINUTE
    await wait(() => machines().length === 0, 15_000, 'retired')
    assert.equal(refusalBackoff(new ProviderError('x', 'capacity')), 5 * MINUTE)
    assert.equal(refusalBackoff(new ProviderError('x', 'quota')), 60_000)
  })

  it('U11.6 starts no machine while the master runs no GitHub release, or its release has no linux-x64 tarball', async () => {
    const created = cloud.created.length
    // A master built from source runs no GitHub release: nothing to install.
    gitHub = undefined
    const id = await run()
    const reason = async (pattern: RegExp, label: string): Promise<Json> =>
      await wait(
        () => {
          const value = c.master.master!.run(id) as Json
          return pattern.test(stage(value)?.reason ?? '')
            ? stage(value)
            : undefined
        },
        10_000,
        label,
      )
    assert.equal(
      (await reason(/runs no GitHub release of Mason/, 'no release')).status,
      'queued',
    )
    assert.equal(cloud.created.length, created)
    // A release (its own entry in the asset cache) without linux-x64 waits too.
    gitHub = { repository: 'EdgeApp/mason', version: '9.9.9' }
    assets = async (): Promise<string[]> => [
      'mason-9.9.9-darwin-arm64.tar.gz',
      'install.sh',
    ]
    await reason(
      /Release v9\.9\.9 of EdgeApp\/mason has no linux-x64 tarball for linux-cloud machines/,
      'the missing tarball',
    )
    assert.equal(cloud.created.length, created)
    // Once the release lists the tarball, a machine installs it from GitHub.
    assets = async (): Promise<string[]> => [
      'mason-9.9.9-linux-x64.tar.gz',
      'install.sh',
    ]
    offset += 11 * MINUTE
    assert.equal((await finish(id)).status, 'succeeded')
    assert.equal(cloud.created.length, created + 1)
    assert.match(
      cloud.created.at(-1)!.userData,
      /releases\/latest\/download\/install\.sh -o \/root\/mason-install\.sh\n  bash \/root\/mason-install\.sh --version 9\.9\.9\n/,
    )
    gitHub = { repository: 'EdgeApp/mason', version }
    assets = releaseAssets
    offset += 6 * MINUTE
    await wait(() => machines().length === 0, 15_000, 'retired')
  })
  it('U11.7 counts machine time and snapshot storage per month, warns at 80% and stops at the cap', async () => {
    const pools = c.master.master!.pools
    const db = c.master.master!.database.db
    const now = Date.now() + offset
    const start = Date.UTC(
      new Date(now).getUTCFullYear(),
      new Date(now).getUTCMonth(),
      1,
    )
    // Two minutes just before now, inside this month however little of it has passed.
    db.prepare(
      "INSERT INTO cloud_machines(pool,state,size,created_at,destroyed_at) VALUES('linux-cloud','destroyed','costly',?,?)",
    ).run(Math.max(start, now - 2 * MINUTE), now)
    const spend = await pools.spend(now)
    assert(spend >= 0.1, String(spend))
    await c.master.master!.settings.set(admin, 'cloud', {
      monthlyBudget: spend / 0.85,
      pools: [pool()],
    })
    offset += 1000
    await wait(
      () => /Cloud spend this month/.test(c.master.master!.notices().join(' ')),
      5_000,
      'the warning',
    )
    await c.master.master!.settings.set(admin, 'cloud', {
      monthlyBudget: 0.05,
      pools: [pool()],
    })
    const id = await run()
    const waiting = await wait(
      () => {
        const value = c.master.master!.run(id) as Json
        return /budget of \$0\.05 is spent/.test(stage(value)?.reason ?? '')
          ? stage(value)
          : undefined
      },
      10_000,
      'the budget reason',
    )
    assert.equal(waiting.status, 'queued')
    assert.match(
      c.master.master!.notices().join(' '),
      /budget of \$0\.05 is spent/,
    )
    // Raising the cap resumes creation for the waiting stage.
    await c.master.master!.settings.set(admin, 'cloud', {
      monthlyBudget: 200,
      pools: [pool()],
    })
    offset += 1000
    assert.equal((await finish(id)).status, 'succeeded')
    // A new month starts from nothing spent.
    const next =
      Date.UTC(
        new Date(now).getUTCFullYear(),
        new Date(now).getUTCMonth() + 1,
        1,
      ) + 3_600_000
    assert(spend > 0.05)
    assert((await pools.spend(next)) < 0.05)
  })

  it('U3.2/U3.3 machines install the master’s release from GitHub, not the host, once its assets list a linux-x64 tarball', async () => {
    const master = c.master.master!
    // Earlier machines retire first, so the stage needs a new one.
    offset += 6 * MINUTE
    await wait(
      () => machines().length === 0,
      15_000,
      'earlier machines retired',
    )
    // The host stays set and is never used: a fresh machine need not trust
    // its certificate. A release of its own keeps the asset cache out of it.
    gitHub = { repository: 'EdgeApp/mason', version: '9.9.8' }
    try {
      let asked = 0
      assets = async (): Promise<string[]> => {
        asked++
        throw new Error('GitHub answered 503')
      }
      const id = await run()
      const reason = async (pattern: RegExp, label: string): Promise<Json> =>
        await wait(
          () => {
            const value = master.run(id) as Json
            return pattern.test(stage(value)?.reason ?? '')
              ? stage(value)
              : undefined
          },
          10_000,
          label,
        )
      await reason(
        /Cannot read release v.* on GitHub for \S+ machines: GitHub answered 503/,
        'the GitHub failure',
      )
      assert(asked >= 1)
      // A failure is asked again after a minute.
      const created = cloud.created.length
      assets = async (): Promise<string[]> => [
        'mason-9.9.8-linux-x64.tar.gz',
        'install.sh',
      ]
      offset += MINUTE + 1000
      assert.equal((await finish(id)).status, 'succeeded')
      assert.equal(cloud.created.length, created + 1)
      const spec = cloud.created.at(-1)!
      assert.match(
        spec.userData,
        new RegExp(
          `curl -fsSL https://github.com/[\\w.-]+/[\\w.-]+/releases/latest/download/install.sh -o /root/mason-install.sh\n  bash /root/mason-install.sh --version 9\\.9\\.8\n`,
        ),
      )
      assert.match(spec.userData, /# Mason 9\.9\.8/)
      assert(!spec.userData.includes('builds.example.test'))
      offset += 6 * MINUTE
      await wait(() => machines().length === 0, 15_000, 'retired')
    } finally {
      gitHub = { repository: 'EdgeApp/mason', version }
      assets = releaseAssets
    }
  })

  it('U3.4/U3.5 the Pools panel offers the provider’s regions, sizes and images; pools are added, edited and removed through the API', async () => {
    const master = c.master.master!
    const admin = c.admin
    const paul = master.people
      .list({ role: 'admin', label: 'pools' })
      .find((person) => person.username === 'paul')!
    const { token } = master.auth.start(paul.id, '127.0.0.1')
    // The Nodes page is the web app's; its Pools panel reads the pools and
    // each DigitalOcean account's regions, sizes and images.
    const nodes = await pinnedFetch(
      c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') + '/nodes',
      { headers: { cookie: `${MASTER_SESSION_COOKIE}=${token}` } },
      c.master.web!.certificate!.pin,
    )
    assert.equal(nodes.status, 200)
    assert.match(await nodes.text(), /<div id="root"><\/div>/)
    const readCatalog = async (): Promise<Json> => {
      const reply = await c.api(
        'GET',
        '/api/v2/cloud/accounts/do/catalog',
        undefined,
        admin,
      )
      assert.equal(reply.status, 200, reply.text)
      return reply.json
    }
    const offered = await readCatalog()
    assert.deepEqual(
      offered.regions.find((region: Json) => region.slug === 'sfo3'),
      { slug: 'sfo3', name: 'San Francisco 3' },
    )
    const size = offered.sizes.find(
      (entry: Json) => entry.slug === 's-2vcpu-4gb',
    )
    assert.deepEqual([size.description, size.priceMonthly], ['Basic', 24])
    assert(
      offered.images.some((image: Json) => image.slug === 'ubuntu-24-04-x64'),
    )
    assert(
      (await c.api('GET', '/api/v2/cloud/pools', undefined, admin)).json.some(
        (pool: Json) => pool.name === 'linux-cloud',
      ),
    )
    // The catalog is asked once for ten minutes.
    const calls = cloud.catalogCalls
    await readCatalog()
    assert.equal(cloud.catalogCalls, calls)
    // A form's text fields are typed for the area.
    assert.deepEqual(
      poolInput({
        maxNodes: '2',
        slots: '',
        labels: 'docker, gpu ,',
        name: 'x',
      }),
      {
        maxNodes: 2,
        slots: undefined,
        labels: ['docker', 'gpu'],
        name: 'x',
      },
    )
    assert.deepEqual(poolInput(undefined), {})
    const form = {
      account: 'do',
      name: 'big',
      type: 'linux-big',
      region: 'sfo3',
      size: 's-2vcpu-4gb',
      image: 'ubuntu-24-04-x64',
      labels: 'docker',
      maxNodes: '2',
      slots: '2',
      ttlMinutes: '5',
      maxHoursPerNode: '12',
    }
    const bad = await c.api(
      'POST',
      '/api/v2/cloud/pools',
      { ...form, maxNodes: '0' },
      admin,
    )
    assert.equal(bad.status, 400)
    assert.match(
      bad.json.error,
      /pool.maxNodes is a whole number of at least 1$/,
    )
    const added = await c.api('POST', '/api/v2/cloud/pools', form, admin)
    assert.equal(added.status, 201, added.text)
    assert.deepEqual(added.json, {
      name: 'big',
      type: 'linux-big',
      account: 'do',
      provider: 'digitalocean',
      region: 'sfo3',
      size: 's-2vcpu-4gb',
      image: 'ubuntu-24-04-x64',
      labels: ['docker'],
      maxNodes: 2,
      slots: 2,
      ttlMinutes: 5,
      maxHoursPerNode: 12,
    })
    assert.equal(
      (await c.api('POST', '/api/v2/cloud/pools', form, admin)).status,
      409,
    )
    // A cloud-account pool made without labels or a type is the cloud's
    // and builds: its machines run no setup.
    const unlabelled: Record<string, string> = { ...form }
    delete unlabelled.labels
    delete unlabelled.type
    const plain = await c.api(
      'POST',
      '/api/v2/cloud/pools',
      { ...unlabelled, name: 'plain' },
      admin,
    )
    assert.equal(plain.status, 201, plain.text)
    assert.deepEqual(
      [plain.json.type, plain.json.labels],
      ['cloud', ['builder']],
    )
    assert.equal(
      (await c.api('DELETE', '/api/v2/cloud/pools/plain', undefined, admin))
        .status,
      200,
    )
    const listed = await c.api('GET', '/api/v2/cloud/pools', undefined, admin)
    assert.deepEqual(
      listed.json.map((pool: Json) => pool.name),
      ['linux-cloud', 'big'],
    )
    const catalog = await c.api(
      'GET',
      '/api/v2/cloud/accounts/do/catalog',
      undefined,
      admin,
    )
    assert.deepEqual(
      catalog.json.regions.map((region: Json) => region.slug),
      ['nyc3', 'sfo3'],
    )
    assert.equal(
      (
        await c.api(
          'GET',
          '/api/v2/cloud/accounts/none/catalog',
          undefined,
          admin,
        )
      ).status,
      404,
    )
    // A machine of the pool survives an edit, which keeps the pool's name.
    const db = master.database.db
    db.prepare(
      "INSERT INTO cloud_machines(pool,account,state,size,created_at,provider_id) VALUES('big','do','creating','s-2vcpu-4gb',?,'none')",
    ).run(Date.now() + offset)
    const edited = await c.api(
      'PUT',
      '/api/v2/cloud/pools/big',
      { ...form, name: 'renamed', maxNodes: '3' },
      admin,
    )
    assert.equal(edited.status, 200, edited.text)
    assert.equal(edited.json.name, 'big')
    assert.equal(edited.json.maxNodes, 3)
    assert.equal(machines().filter((row) => row.pool === 'big').length, 1)
    assert.equal(
      (await c.api('PUT', '/api/v2/cloud/pools/none', form, admin)).status,
      404,
    )
    // Removing the pool retires its machines.
    db.prepare(
      "INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,version) VALUES('mldsa65:gone','','','worker','203.0.113.8',9310,'mason-big-1',0,?)",
    ).run(version)
    db.prepare(
      "UPDATE cloud_machines SET state='ready',fingerprint='mldsa65:gone' WHERE pool='big'",
    ).run()
    // A whole pass leaves it: the first may join one already under way.
    await master.pools.tick()
    await master.pools.tick()
    // The Pools panel lists each pool's machines with their state.
    const panel = await c.api('GET', '/api/v2/cloud/pools', undefined, admin)
    assert.deepEqual(
      panel.json
        .find((pool: Json) => pool.name === 'big')
        .machines.map((machine: Json) => machine.state),
      ['ready'],
    )
    assert.equal(
      (await c.api('DELETE', '/api/v2/cloud/pools/big', undefined, admin))
        .status,
      200,
    )
    assert.equal(
      (await c.api('DELETE', '/api/v2/cloud/pools/big', undefined, admin))
        .status,
      404,
    )
    await wait(
      () => machines().every((row) => row.pool !== 'big'),
      10_000,
      'the removed pool’s machine retired',
    )
  })

  it('U11.10 counts test storage’s stored bytes in the month’s spend, and a spent budget refuses a test Space', async () => {
    const master = c.master.master!
    const db = master.database.db
    const now = Date.now() + offset
    const date = new Date(now)
    const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
    const month =
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) - start
    const before = await master.cloudSpend.total(now)
    // 1000 GiB stored since the month began: 1000 × $0.02 × the month's share so far.
    db.prepare(
      "INSERT INTO test_storage(name,account,region,endpoint,owner,owner_label,state,created_at,expires_at,bytes) VALUES('spend-check','do','sfo3','https://sfo3.digitaloceanspaces.com','account:1','Mona','ready',?,?,?)",
    ).run(start, now + 3_600_000, 1000 * 2 ** 30)
    try {
      const added = (await master.cloudSpend.total(now)) - before
      const expected = (1000 * 0.02 * (now - start)) / month
      assert(Math.abs(added - expected) < 1e-9, `${added} vs ${expected}`)
    } finally {
      db.prepare("DELETE FROM test_storage WHERE name='spend-check'").run()
    }
    // A spent budget, read when the create asks, refuses it and writes no row.
    const cloudSetting = master.settings.value('cloud') as Json
    await master.settings.set(admin, 'cloud', {
      ...cloudSetting,
      monthlyBudget: 0,
    })
    try {
      await assert.rejects(
        master.testStorage.create(
          { role: 'admin', accountId: 1, label: 'account:1' },
          { region: 'sfo3', name: 'over-budget' },
        ),
        {
          message:
            'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
        },
      )
      assert.equal(
        db
          .prepare(
            "SELECT COUNT(*) n FROM test_storage WHERE name='over-budget'",
          )
          .get()!.n,
        0,
      )
    } finally {
      await master.settings.set(admin, 'cloud', cloudSetting)
    }
  })

  it('U11.11 test storage and test machines draw on one nonzero budget: either one’s spend alone refuses the other’s create, and the budget route counts both', async () => {
    const master = c.master.master!
    const db = master.database.db
    const owner = { role: 'admin' as const, accountId: 1, label: 'account:1' }
    const month = (
      now: number,
    ): { start: number; end: number; share: number } => {
      const date = new Date(now)
      const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
      const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
      return { start, end, share: (now - start) / (end - start) }
    }
    // An hour into a month at least, for the stored bytes to have cost their
    // share, and not so near its end that the next one begins meanwhile.
    const left = month(Date.now() + offset).end - (Date.now() + offset)
    if (left < MINUTE) offset += left
    const gone = Date.now() + offset - month(Date.now() + offset).start
    if (gone < 60 * MINUTE) offset += 60 * MINUTE - gone
    const budget = Math.ceil(await master.cloudSpend.total()) + 10
    const cloudSetting = master.settings.value('cloud') as Json | undefined
    await master.settings.set(admin, 'cloud', {
      ...cloudSetting,
      monthlyBudget: budget,
      // Somewhere to make the test machine, were the budget not spent.
      pools: [
        ...((cloudSetting?.pools as Json[] | undefined) ?? []),
        {
          name: 'budget-tests',
          provider: 'digitalocean',
          account: 'do',
          region: 'nyc3',
          size: 's-1vcpu-1gb',
          image: 'ubuntu-24-04-x64',
          labels: ['tester'],
          maxNodes: 1,
        },
      ],
    })
    const readBudget = async (): Promise<Json> => {
      const reply = await c.api(
        'GET',
        '/api/v2/cloud/budget',
        undefined,
        c.admin,
      )
      assert.equal(reply.status, 200, reply.text)
      return reply.json
    }
    const refused = budgetSpent(budget, Date.now() + offset)
    try {
      // Stored bytes worth twice the budget, since the month began.
      const { start, share } = month(Date.now() + offset)
      db.prepare(
        "INSERT INTO test_storage(name,account,region,endpoint,owner,owner_label,state,created_at,expires_at,bytes) VALUES('one-budget','do','sfo3','https://sfo3.digitaloceanspaces.com','account:1','Mona','ready',?,?,?)",
      ).run(
        start,
        Date.now() + offset + 3_600_000,
        Math.ceil(((2 * budget) / (0.02 * Math.max(share, 1e-3))) * 2 ** 30),
      )
      offset += 1000
      await wait(
        () => master.pools.notice() === refused,
        10_000,
        'the pools’ pass to see test storage’s spend',
      )
      await assert.rejects(
        master.testMachines.create(owner, {
          platform: { os: 'ubuntu' },
          ttlMinutes: 60,
          purpose: 'one budget',
        }),
        { message: refused },
      )
      let read = await readBudget()
      assert(read.spent >= budget, JSON.stringify(read))
      assert.equal(read.testMachines, 0)
      db.prepare("DELETE FROM test_storage WHERE name='one-budget'").run()
      offset += 1000
      await wait(
        () => master.pools.notice() !== refused,
        10_000,
        'the pass to see the Space gone',
      )
      // A test machine alive since the month began, priced at twice the budget.
      const now = Date.now() + offset
      const hours = Math.max((now - month(now).start) / 3_600_000, 1e-3)
      db.prepare(
        `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,reason,created_at,expires_at,destroyed_at)
         VALUES('tm-onebudget0','account:1','budget','[]','{}','ubuntu','24.04','x64','fixture',NULL,'fixture','vm',2,4,20,?,'{}','inbound','ssh-ed25519 AAAA','k','destroyed','deleted',?,?,?)`,
      ).run(
        (2 * budget) / hours,
        month(now).start,
        now + 3_600_000,
        now + 30 * 86_400_000,
      )
      offset += 1000
      await wait(
        () => master.pools.notice() === refused,
        10_000,
        'the pools’ pass to see the test machine’s spend',
      )
      await assert.rejects(
        master.testStorage.create(owner, {
          region: 'sfo3',
          name: 'one-budget-refused',
        }),
        { message: refused },
      )
      read = await readBudget()
      assert(read.testMachines >= budget, JSON.stringify(read))
      assert(read.spent >= read.testMachines, JSON.stringify(read))
    } finally {
      db.prepare("DELETE FROM test_storage WHERE name='one-budget'").run()
      db.prepare("DELETE FROM test_machines WHERE id='tm-onebudget0'").run()
      await master.settings.set(admin, 'cloud', cloudSetting)
    }
  })

  it('U11.12 a pool never uses an AWS account, and a stored one gets no provider and sends DigitalOcean no AWS secret', async () => {
    const master = c.master.master!
    const settings = master.settings
    const secret = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
    await settings.set(admin, 'cloudAccounts', {
      accounts: [
        ...master.cloudAccounts.all().map((account) => ({
          ...account,
          key: { keep: true },
        })),
        {
          id: 'df',
          name: 'Device Farm',
          provider: 'aws',
          key: secret,
          accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        },
      ],
    })
    const stored = (settings.value('cloud') ?? {
      monthlyBudget: 200,
      pools: [],
    }) as Json
    for (const provider of [undefined, 'digitalocean', 'nomac'])
      await assert.rejects(
        settings.set(admin, 'cloud', {
          ...stored,
          pools: [
            ...stored.pools,
            pool({ name: 'farm', account: 'df', provider }),
          ],
        }),
        /pool farm: account df is an AWS account; pools use DigitalOcean or NoMac accounts/,
      )
    await assert.rejects(
      settings.set(admin, 'cloud', { pools: [{ account: 'df' }] }),
      /^Error: pool: account df is an AWS account/,
    )
    const refused = await c.api(
      'POST',
      '/api/v2/cloud/pools',
      poolInput({ ...pool({ name: 'farm', account: 'df' }), maxNodes: '1' }),
      c.admin,
    )
    assert.equal(refused.status, 400, refused.text)
    assert.match(refused.json.error, /account df is an AWS account/)
    // A row edited to name the AWS account gets no provider: no pass hands
    // its secret to DigitalOcean.
    const db = master.database.db
    db.prepare("UPDATE settings SET value=? WHERE area='cloud'").run(
      JSON.stringify({
        ...stored,
        pools: [
          {
            ...pool({ name: 'farm', type: 'farm', account: 'df' }),
            provider: 'digitalocean',
            labels: [],
            maxHoursPerNode: 24,
          },
          ...stored.pools,
        ],
      }),
    )
    try {
      assert.equal(master.pools.providerOf('df'), undefined)
      assert.notEqual(master.pools.providerOf('do'), undefined)
      tokens.length = 0
      const firewalls = cloud.firewalls.length
      await master.pools.tick()
      await master.pools.tick()
      assert(!tokens.includes(secret), 'the AWS secret reached DigitalOcean')
      assert.equal(cloud.firewalls.length, firewalls)
    } finally {
      db.prepare("UPDATE settings SET value=? WHERE area='cloud'").run(
        JSON.stringify(stored),
      )
    }
    await settings.set(admin, 'cloudAccounts', {
      accounts: master.cloudAccounts
        .all()
        .filter((account) => account.id !== 'df')
        .map((account) => ({ ...account, key: { keep: true } })),
    })
  })

  it('a browser pool machine pairs with no stage slots, offers its pool’s browsers, is pushed again on a pool edit, and keeps its role while it lives', async () => {
    const master = c.master.master!
    const settings = master.settings
    // Standing alone too: the DigitalOcean account the suite adds first.
    if (master.cloudAccounts.get('do') == null)
      await settings.set(admin, 'cloudAccounts', {
        accounts: [
          ...master.cloudAccounts
            .all()
            .map((account) => ({ ...account, key: { keep: true } })),
          {
            id: 'do',
            name: 'DigitalOcean',
            provider: 'digitalocean',
            key: TOKEN,
          },
        ],
      })
    const stored = (master.settings.value('cloud') ?? { pools: [] }) as Json
    const ZERO = { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 }
    const web = (browsers?: Record<string, number>): Json => ({
      ...pool({ name: 'web', type: undefined, labels: undefined }),
      ...(browsers == null ? {} : { browsers }),
    })
    const save = async (pools: Json[]): Promise<void> => {
      await settings.set(admin, 'cloud', { ...stored, pools })
    }
    // Each push the runtime schedules, by node.
    const pushed: string[] = []
    const schedulePush = master.nodeDevices.schedulePush.bind(
      master.nodeDevices,
    )
    master.nodeDevices.schedulePush = (fingerprint: string): void => {
      pushed.push(fingerprint)
      schedulePush(fingerprint)
    }
    const pushApplied = master.nodeDevices.pushApplied.bind(master.nodeDevices)
    try {
      await save([...stored.pools, web({ generic: 2 })])
      // No demand starts a browser pool's machine before the lease hook:
      // start one as it will.
      const inner = master.pools as unknown as {
        create: (pool: Json, installer: Json) => Promise<void>
      }
      await inner.create(master.pools.pool('web'), {
        repository: 'EdgeApp/mason',
        version,
      })
      assert.match(cloud.created.at(-1)!.userData, /libnss3/)
      const row = await wait(
        () =>
          master.pools
            .machines('web')
            .find((machine) => machine.state === 'ready'),
        30_000,
        'the web machine paired',
      )
      const fp = row.fingerprint!
      assert.equal(row.browsers, 1)
      assert.equal(master.registry.get(fp)!.slots, 0)
      // Pushed once its row names it the pool's.
      assert(pushed.includes(fp), JSON.stringify(pushed))
      assert.equal(master.pools.ownerOf(fp), 'web')
      assert.deepEqual(master.pools.browserNodes(), [fp])
      assert.deepEqual(master.nodeDevices.configFor(fp, 1).browsers, {
        ...ZERO,
        generic: 2,
      })
      assert.equal(master.nodeDevices.browsersView(fp).pool, 'web')
      // A build pool's machines are no pool's for browsers.
      for (const machine of master.pools.machines('linux-cloud'))
        if (machine.fingerprint != null)
          assert.equal(master.pools.ownerOf(machine.fingerprint), undefined)
      // The node's own PUT is 409.
      const put = await c.api('PUT', `/api/v2/nodes/${fp}/browsers`, {
        sets: { generic: 1 },
      })
      assert.equal(put.status, 409, put.text)
      assert.match(put.json.error, /takes its browsers from the web pool/)
      // A pool edit pushes the ready browser machine, and no other node.
      pushed.length = 0
      await save([...stored.pools, web({ generic: 3 })])
      assert.deepEqual(pushed, [fp])
      assert.deepEqual(master.nodeDevices.configFor(fp, 2).browsers, {
        ...ZERO,
        generic: 3,
      })
      // Removed while it lives: zero counts, still the pool's.
      pushed.length = 0
      await save(stored.pools)
      assert.deepEqual(pushed, [fp])
      assert.equal(master.nodeDevices.configFor(fp, 3).browsers, undefined)
      assert.equal(master.pools.ownerOf(fp), 'web')
      assert.equal(master.nodeDevices.browsersView(fp).pool, 'web')
      // Added back as a build pool: refused; as a browser pool: taken.
      await assert.rejects(save([...stored.pools, web()]), {
        message:
          'Pool web: it has 1 live machines; wait for them to retire before changing whether it offers browsers',
      })
      await save([...stored.pools, web({ generic: 1 })])
      assert.equal(master.nodeDevices.configFor(fp, 4).browsers?.generic, 1)
      // Its retire drains it first: this fake machine's node does not
      // apply the drain push, so the retire is put off and it stays.
      await master.pools.retire(row, 'Idle for 5 minutes')
      assert.equal(master.pools.ownerOf(fp), 'web')
      assert.equal(
        master.pools.machines('web').find((one) => one.id === row.id)?.state,
        'ready',
      )
      // Applied, it retires.
      master.nodeDevices.pushApplied = async (): Promise<boolean> =>
        await Promise.resolve(true)
      await master.pools.retire(row, 'Idle for 5 minutes')
      assert.equal(master.pools.ownerOf(fp), undefined)
    } finally {
      master.nodeDevices.schedulePush = schedulePush
      master.nodeDevices.pushApplied = pushApplied
      await settings.set(admin, 'cloud', stored)
    }
  })

  it('records a browser pool machine’s probe from its reports and at pairing, lists it, warns on a save, and prunes it on a size change', async () => {
    const master = c.master.master!
    const settings = master.settings
    if (master.cloudAccounts.get('do') == null)
      await settings.set(admin, 'cloudAccounts', {
        accounts: [
          ...master.cloudAccounts
            .all()
            .map((account) => ({ ...account, key: { keep: true } })),
          {
            id: 'do',
            name: 'DigitalOcean',
            provider: 'digitalocean',
            key: TOKEN,
          },
        ],
      })
    const stored = (master.settings.value('cloud') ?? { pools: [] }) as Json
    const body = (browsers: Record<string, number>, size?: string): Json => {
      const web: Json = {
        ...pool({ name: 'probed', ...(size == null ? {} : { size }) }),
        browsers,
      }
      delete web.type
      delete web.labels
      return web
    }
    const machine = (fingerprint: string): number =>
      Number(
        master.database.db
          .prepare(
            "INSERT INTO cloud_machines(pool,state,size,image,created_at,fingerprint,browsers) VALUES('probed','ready','s-1vcpu-1gb','ubuntu-24-04-x64',0,?,1)",
          )
          .run(fingerprint).lastInsertRowid,
      )
    const record = (): Json =>
      master.database.db
        .prepare("SELECT * FROM pool_browser_probes WHERE pool='probed'")
        .get()
    const listed = async (): Promise<Json> =>
      (await c.api('GET', '/api/v2/cloud/pools', undefined, c.admin)).json.find(
        (entry: Json) => entry.name === 'probed',
      )
    const ok = {
      state: 'ok',
      source: 'chromium',
      browser: 'Chrome/131.0.6778.86',
      gpu: false,
      videoDecode: false,
      hevc: false,
      checkedAt: '2026-12-13T00:05:00.000Z',
    }
    // Each probe the runtime hands the pools.
    const recorded: string[] = []
    const recordProbe = master.pools.recordProbe.bind(master.pools)
    master.pools.recordProbe = (fingerprint, probe): void => {
      recorded.push(`${fingerprint} ${probe.state}`)
      recordProbe(fingerprint, probe)
    }
    const rows: number[] = []
    try {
      const added = await c.api(
        'POST',
        '/api/v2/cloud/pools',
        body({ generic: 2, gpu: 1 }),
        c.admin,
      )
      assert.equal(added.status, 201, added.text)
      // No record yet: nothing to warn of.
      assert.equal(added.json.warnings, undefined)
      assert.equal((await listed()).browserProbe, undefined)
      rows.push(machine('fp-probed-1'))
      master.nodeDevices.discovered('fp-probed-1', {
        devices: [],
        browsers: { ...ok, state: 'checking' },
      })
      assert.deepEqual(recorded, [])
      master.nodeDevices.discovered('fp-probed-1', {
        devices: [],
        browsers: ok,
      })
      // A report that repeats the finished probe records nothing again.
      master.nodeDevices.discovered('fp-probed-1', {
        devices: [],
        browsers: ok,
      })
      assert.deepEqual(recorded, ['fp-probed-1 ok'])
      assert.deepEqual((await listed()).browserProbe, {
        supported: ['generic'],
        browser: 'Chrome/131.0.6778.86',
        at: Date.parse(ok.checkedAt),
      })
      // A save that asks for GPU answers the warning, and still saves.
      const put = await c.api(
        'PUT',
        '/api/v2/cloud/pools/probed',
        body({ generic: 2, gpu: 1 }),
        c.admin,
      )
      assert.equal(put.status, 200, put.text)
      assert.deepEqual(put.json.warnings, [
        'The probed pool’s machines last offered Generic only (no GPU), so its GPU browsers will not be offered',
      ])
      assert.deepEqual(asPoolSaveAnswer(put.json).warnings, put.json.warnings)
      const generic = await c.api(
        'PUT',
        '/api/v2/cloud/pools/probed',
        body({ generic: 3 }),
        c.admin,
      )
      assert.equal(generic.status, 200, generic.text)
      assert(!('warnings' in generic.json), generic.text)
      // Another size: the cloud change prunes the record.
      const bigger = await c.api(
        'PUT',
        '/api/v2/cloud/pools/probed',
        body({ generic: 3, gpu: 1 }, 's-2vcpu-4gb'),
        c.admin,
      )
      assert.equal(bigger.status, 200, bigger.text)
      assert.equal(bigger.json.warnings, undefined)
      assert.equal(record(), undefined)
      assert.equal((await listed()).browserProbe, undefined)
      // Back to the machines' size; a node that reported its probe before
      // its row named it the pool's is recorded once it pairs.
      await c.api(
        'PUT',
        '/api/v2/cloud/pools/probed',
        body({ generic: 3 }),
        c.admin,
      )
      recorded.length = 0
      master.nodeDevices.discovered('fp-probed-2', {
        devices: [],
        browsers: { ...ok, gpu: true },
      })
      assert.deepEqual(recorded, ['fp-probed-2 ok'])
      assert.equal(record(), undefined)
      rows.push(machine('fp-probed-2'))
      const options = (master.pools as unknown as { options: PoolsOptions })
        .options
      options.paired!('fp-probed-2')
      assert.deepEqual(recorded, ['fp-probed-2 ok', 'fp-probed-2 ok'])
      assert.deepEqual((await listed()).browserProbe.supported, [
        'generic',
        'gpu',
      ])
      // A node with no finished probe records nothing at pairing.
      options.paired!('fp-probed-3')
      assert.equal(recorded.length, 2)
      // A recording that throws is logged; the report is still taken.
      master.pools.recordProbe = (): void => {
        throw new Error('the database is locked')
      }
      master.nodeDevices.discovered('fp-probed-1', {
        devices: [],
        browsers: { ...ok, checkedAt: '2026-12-13T00:09:00.000Z' },
      })
      assert.equal(
        master.nodeDevices.finishedProbe('fp-probed-1')?.checkedAt,
        '2026-12-13T00:09:00.000Z',
      )
    } finally {
      master.pools.recordProbe = recordProbe
      for (const id of rows)
        master.database.db
          .prepare("UPDATE cloud_machines SET state='destroyed' WHERE id=?")
          .run(id)
      await settings.set(admin, 'cloud', stored)
    }
    // The pool removed: its record goes with it.
    assert.equal(record(), undefined)
  })
})

describe('Pool machines older than the master', function () {
  this.timeout(120_000)

  it('U11.9 a pool machine older than the master takes no stage until GitHub answers; once its release is there it retires after its stage, and gets no update push', async () => {
    const dir = root()
    const cloud = new FakeCloud(dir)
    // The machines run this checkout's version; the master's release can move past it.
    const [major, minor, patch] = version.split(/[.-]/).map(Number)
    const newer = `${major}.${minor}.${patch! + 1}`
    const newer2 = `${major}.${minor}.${patch! + 2}`
    const newer3 = `${major}.${minor}.${patch! + 3}`
    let gitHub = { repository: 'EdgeApp/mason', version }
    const listed = async (wanted: string): Promise<string[]> => [
      `mason-${wanted}-linux-x64.tar.gz`,
      'install.sh',
    ]
    let assets = listed
    const logs: string[] = []
    const c = await cluster(path.join(dir, 'cluster'), {
      workers: [],
      coWorker: true,
      masterOptions: {
        cloud: {
          provider: () => cloud,
          publicAddress: async () => '203.0.113.7',
          releaseAssets: async (_repository, wanted) => await assets(wanted),
          github: () => gitHub,
          tickMs: 200,
          pairTimeoutMs: 20_000,
          log: (line: string) => {
            logs.push(line)
          },
        },
      },
    })
    try {
      const master = c.master.master!
      await master.settings.set(admin, 'host', {
        origin: 'https://builds.example.test',
      })
      await master.settings.set(admin, 'cloudAccounts', {
        accounts: [
          {
            id: 'do',
            name: 'DigitalOcean',
            provider: 'digitalocean',
            key: TOKEN,
          },
        ],
      })
      await master.settings.set(admin, 'cloud', {
        monthlyBudget: 200,
        pools: [
          {
            name: 'linux-cloud',
            type: 'linux-cloud',
            account: 'do',
            region: 'nyc3',
            size: 's-1vcpu-1gb',
            image: 'ubuntu-24-04-x64',
            maxNodes: 1,
            slots: 1,
            ttlMinutes: 60,
          },
        ],
      })
      const repo = c.repo('fixtures/old-machines')
      repo.commit({
        'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('linux', { on: 'linux-cloud', run: work })
}
export async function work(ctx: Stage) {
  console.log('working')
  await ctx.sleep('2s')
  return ctx.node.name
}
`,
      })
      master.saveProject(admin, 'old-machines', {
        repository: repo.url,
        rules: [{ pattern: '*', mode: 'request' }],
      })
      const start = async (): Promise<string> => {
        const created = await c.api('POST', '/api/v2/runs', {
          project: 'old-machines',
        })
        assert.equal(created.status, 202, created.text)
        return created.json.id as string
      }
      const finish = async (id: string): Promise<Json> =>
        await c.until(
          () => {
            const value = master.run(id) as Json
            return ['succeeded', 'failed', 'cancelled'].includes(value.status)
              ? value
              : undefined
          },
          90_000,
          `run ${id}`,
        )
      const machines = (): Json[] => master.pools.machines()
      const first = await start()
      await c.until(
        () => (master.scheduler.logs(first) ?? '').includes('working'),
        60_000,
        'the first stage working',
      )
      const old = machines()[0]
      const oldName = master.registry.get(old.fingerprint)!.name
      const sleep = async (ms: number): Promise<void> => {
        await new Promise((resolve) => setTimeout(resolve, ms))
      }
      const linux = (id: string): Json => (master.run(id) as Json).stages.at(-1)
      // The master moves to a newer release; GitHub has not answered yet.
      let fail: (error: Error) => void = () => undefined
      assets = async (wanted): Promise<string[]> =>
        wanted === newer
          ? await new Promise<string[]>((_resolve, reject) => {
              fail = reject
            })
          : await listed(wanted)
      gitHub = { repository: 'EdgeApp/mason', version: newer }
      assert.equal(master.pools.draining(old.fingerprint), true)
      const second = await start()
      const done = await finish(first)
      assert.equal(done.status, 'succeeded', master.scheduler.logs(first))
      assert.equal(done.stages.at(-1).output, oldName)
      // Idle, it is neither given the waiting stage nor retired.
      await sleep(1500)
      assert.equal(machines()[0].state, 'ready')
      assert.notEqual(linux(second).status, 'running')
      assert.equal(linux(second).worker ?? null, null)
      // A lookup that fails keeps it at work: no new machine could be made.
      fail(new Error('GitHub is down'))
      await c.until(
        () => (master.scheduler.logs(second) ?? '').includes('working'),
        30_000,
        'the second stage on the old machine',
      )
      // Busy, it keeps its stage when the master's release can replace it.
      gitHub = { repository: 'EdgeApp/mason', version: newer2 }
      await c.until(
        () => master.pools.draining(old.fingerprint),
        5_000,
        'the machine drained',
      )
      const third = await start()
      await sleep(600)
      assert.equal(machines()[0].state, 'ready')
      const kept = await finish(second)
      assert.equal(kept.status, 'succeeded', master.scheduler.logs(second))
      assert.equal(kept.stages.at(-1).output, oldName)
      // Once idle it is retired, not given the waiting stage.
      await c.until(
        () => machines().every((row) => row.id !== old.id),
        30_000,
        'the old machine retired',
      )
      assert(
        logs.includes(
          `Retiring linux-cloud machine ${old.id}: It runs Mason ${version}; the master runs ${newer2}`,
        ),
        logs.join('\n'),
      )
      // Its replacement installs the master's release (here the same checkout).
      gitHub = { repository: 'EdgeApp/mason', version }
      const later = await finish(third)
      assert.equal(later.status, 'succeeded', master.scheduler.logs(third))
      assert.notEqual(later.stages.at(-1).output, oldName)
      assert.equal(cloud.created.length, 2)
      // Pool machines are the pools' to refresh: a newer current release in
      // the master's store goes to its own worker, not to a pool machine.
      const fresh = machines()[0].fingerprint as string
      const platform = inventoryPlatform(master.scheduler.inventoryOf(fresh)!)
      const release = path.join(dir, 'release')
      mkdirSync(release)
      const files: Record<string, string> = {
        'install.sh': '#!/bin/bash\n',
        [`mason-${newer3}-${platform}.tar.gz`]: 'tarball',
      }
      for (const [name, text] of Object.entries(files))
        writeFileSync(path.join(release, name), text)
      writeFileSync(
        path.join(release, 'SHA256SUMS'),
        Object.entries(files)
          .map(
            ([name, text]) =>
              `${createHash('sha256').update(text).digest('hex')}  ${name}`,
          )
          .join('\n') + '\n',
      )
      await master.releases.add(release)
      master.releases.setCurrent(newer3)
      await master.updates.tick()
      const own = master.registry
        .list()
        .find((node) => node.host === IN_PROCESS)!
      assert.equal(master.updates.state(own.fingerprint)?.version, newer3)
      assert.equal(master.updates.state(fresh), undefined)
    } finally {
      await c.close()
      await cloud.close()
    }
  })
})

describe('Pools.providerOf', () => {
  const options = (extra: Partial<PoolsOptions> = {}): PoolsOptions =>
    ({
      master: { now: () => 4242 },
      registry: {},
      setting: () => undefined,
      accountKey: (account: string) =>
        account === 'none' ? undefined : `token-${account}`,
      busy: () => false,
      masterId: 'abc',
      ...extra,
    }) as unknown as PoolsOptions

  it('builds DigitalOcean with the master’s clock, one instance per key', () => {
    const pools = new Pools(options())
    const provider = pools.providerOf('a')
    assert(provider instanceof DigitalOcean)
    assert.equal((provider as unknown as { now: () => number }).now(), 4242)
    assert.equal(pools.providerOf('a'), provider)
    assert.notEqual(pools.providerOf('b'), provider)
    assert.equal(pools.providerOf('none'), undefined)
    assert.equal(pools.providerOf(null), undefined)
  })

  it('answers the instance the pools themselves use', async () => {
    let made = 0
    let catalogs = 0
    const fake = {
      catalog: async () => {
        catalogs++
        return { regions: [], sizes: [], images: [] }
      },
    } as unknown as CloudProvider
    const pools = new Pools(
      options({
        provider: () => {
          made++
          return fake
        },
      }),
    )
    assert.equal(pools.providerOf('a'), fake)
    await pools.catalog('a')
    assert.equal(made, 1)
    assert.equal(catalogs, 1)
  })
})

describe('Pools and test machines share one budget', () => {
  const pool = {
    name: 'linux-cloud',
    type: 'linux-cloud',
    provider: 'digitalocean' as const,
    account: 'do',
    region: 'nyc3',
    size: 's-1vcpu-1gb',
    image: 'ubuntu-24-04-x64',
    labels: [],
    maxNodes: 2,
    slots: 1,
    ttlMinutes: 10,
    maxHoursPerNode: 4,
  }
  const make = (
    setting: CloudSetting,
    machines: number,
    other: boolean,
    broken?: { error?: Error },
  ): { pools: Pools; asked: () => number; master: MasterDatabase } => {
    const now = Date.UTC(2026, 11, 2)
    let asked = 0
    const spend = new CloudSpend({ now: (): number => now })
    const master = new MasterDatabase(new DatabaseSync(':memory:'), () => now)
    const pools = new Pools({
      master,
      registry: {},
      setting: () => setting,
      // No key: no provider is ever asked.
      accountKey: () => undefined,
      busy: () => false,
      masterId: 'abc',
      spend,
    } as unknown as PoolsOptions)
    spend.register(pools.spendSource())
    spend.register({
      kind: 'testMachines',
      spends: () => other,
      rows: async () => {
        asked++
        await Promise.resolve()
        return [
          {
            kind: 'testMachines',
            account: 'do',
            category: 'testMachines',
            owner: 'key:k1',
            dollars: machines,
          },
        ]
      },
    })
    if (broken != null)
      spend.register({
        kind: 'pools',
        spends: () => true,
        rows: async () => {
          if (broken.error != null) throw broken.error
          return await Promise.resolve([
            {
              kind: 'pools',
              account: 'do',
              category: 'buildPools',
              owner: 'pool linux-cloud',
              dollars: 40,
            },
          ])
        },
      })
    return { pools, asked: () => asked, master }
  }

  it('warns at 80% and refuses at the cap with test machines and no pool', async () => {
    const warned = make({ monthlyBudget: 100, pools: [] }, 85, true)
    await warned.pools.tick()
    assert.equal(
      warned.pools.notice(),
      'Cloud spend this month is $85.00 of the $100 budget, past 80%; at this rate it is spent on 2026-12-02 (UTC)',
    )
    const spent = make({ monthlyBudget: 100, pools: [] }, 100, true)
    await spent.pools.tick()
    assert.equal(
      spent.pools.notice(),
      'The monthly cloud budget of $100 is spent. It resets on 2027-01-01 at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget',
    )
    // Nothing spent besides pools, and no pool: nothing is read, and a $0
    // budget is spent all the same.
    const idle = make({ monthlyBudget: 0, pools: [] }, 0, false)
    await idle.pools.tick()
    assert.equal(idle.asked(), 0)
    assert.equal(
      idle.pools.notice(),
      'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
    )
    // A snapshot kept this month is the pools' own spend: it is read.
    idle.master.db
      .prepare(
        "INSERT INTO cloud_snapshots(pool,provider_id,size_gb,version,created_at,deleted_at) VALUES('linux-cloud','s-1',1,'1.0.0',?,?)",
      )
      .run(Date.UTC(2026, 10, 1), Date.UTC(2026, 11, 1, 1))
    await idle.pools.tick()
    assert.equal(idle.asked(), 1)
  })

  it('U15 a pool’s machine and its snapshots stay what they were made as, under their own account; a VM host’s cost nothing', async () => {
    const now = Date.UTC(2026, 11, 2)
    const hour = 3_600_000
    const master = new MasterDatabase(new DatabaseSync(':memory:'), () => now)
    const pools = new Pools({
      master,
      registry: {},
      // The web pool has dropped its browsers since.
      setting: () => ({
        monthlyBudget: 100,
        pools: [
          { ...pool, name: 'web', account: 'do' },
          { ...pool, name: 'linux', account: 'do2' },
        ],
      }),
      accountKey: (id: string) => (id === 'gone' ? undefined : 'key'),
      provider: () => ({
        priceHourly: async (): Promise<number> => await Promise.resolve(2),
      }),
      busy: () => false,
      masterId: 'abc',
      spend: new CloudSpend({ now: (): number => now }),
    } as unknown as PoolsOptions)
    const machine = (
      id: number,
      pool: string,
      account: string | null,
      browsers: 0 | 1,
    ): void => {
      master.db
        .prepare(
          "INSERT INTO cloud_machines(id,pool,account,state,size,created_at,destroyed_at,browsers) VALUES(?,?,?,'destroyed','s',?,?,?)",
        )
        .run(id, pool, account, now - 2 * hour, now - hour, browsers)
    }
    const snapshot = (
      pool: string,
      account: string | null,
      source: number | null,
    ): void => {
      master.db
        .prepare(
          "INSERT INTO cloud_snapshots(pool,account,provider_id,source_machine,size_gb,version,created_at) VALUES(?,?,'s',?,10,'1.0.0',?)",
        )
        .run(pool, account, source, now - hour)
    }
    machine(1, 'web', 'do', 1)
    machine(2, 'web', 'do', 0)
    machine(3, 'linux', null, 0)
    machine(4, 'pve', 'host:fp', 0)
    snapshot('web', 'do', 1)
    snapshot('web', 'do', 2)
    // Its machine's row unknown: a build pool's.
    snapshot('linux', null, null)
    snapshot('old', 'gone', 1)
    snapshot('older', null, null)
    snapshot('pve', 'host:fp', 4)
    const rows = await pools.spendSource().rows(Date.UTC(2026, 11, 1), now)
    assert.deepEqual(
      rows.map((row) => [row.item, row.account, row.category]),
      [
        ['web', 'do', 'browserPools'],
        ['web', 'do', 'buildPools'],
        ['linux', 'do2', 'buildPools'],
        ['web', 'do', 'browserPools'],
        ['web', 'do', 'buildPools'],
        ['linux', 'do2', 'buildPools'],
        ['old', 'gone', 'browserPools'],
        ['older', 'unknown', 'buildPools'],
      ],
    )
    assert.deepEqual(
      rows.slice(0, 3).map((row) => row.dollars),
      [2, 2, 2],
    )
    assert(rows.every((row) => row.dollars > 0))
    // U8: which machine each is for, only when callers are asked for.
    assert(rows.every((row) => !('poolMachine' in row)))
    const callers = await pools
      .spendSource()
      .rows(Date.UTC(2026, 11, 1), now, { callers: true })
    assert.deepEqual(
      callers.map((row) => row.poolMachine),
      [1, 2, 3, ...Array.from({ length: 5 }, () => undefined)],
    )
    assert.deepEqual(
      callers.map((row) => row.dollars),
      rows.map((row) => row.dollars),
    )
  })

  it('U8 reads the settings for each account and pool once, whatever the number of machines and snapshots', async () => {
    const hour = 3_600_000
    const now = Date.UTC(2026, 11, 19)
    const master = new MasterDatabase(new DatabaseSync(':memory:'), () => now)
    let reads = 0
    const pools = new Pools({
      master,
      registry: {},
      setting: () => {
        reads++
        return {
          monthlyBudget: 100,
          pools: [
            { ...pool, name: 'web', account: 'do' },
            { ...pool, name: 'linux', account: 'do2' },
          ],
        }
      },
      accountKey: (id: string) => {
        reads++
        return id === 'gone' ? undefined : 'key'
      },
      accountProvider: () => {
        reads++
        return 'digitalocean'
      },
      provider: () => ({
        priceHourly: async (): Promise<number> => await Promise.resolve(2),
      }),
      busy: () => false,
      masterId: 'abc',
      spend: new CloudSpend({ now: (): number => now }),
    } as unknown as PoolsOptions)
    const add = (times: number): void => {
      for (let n = 0; n < times; n++)
        for (const [name, account] of [
          ['web', 'do'],
          ['linux', null],
          ['old', 'gone'],
        ] as const) {
          master.db
            .prepare(
              "INSERT INTO cloud_machines(pool,account,state,size,created_at,destroyed_at,browsers) VALUES(?,?,'destroyed','s',?,?,0)",
            )
            .run(name, account, now - 2 * hour, now - hour)
          master.db
            .prepare(
              "INSERT INTO cloud_snapshots(pool,account,provider_id,size_gb,version,created_at) VALUES(?,?,'s',10,'1.0.0',?)",
            )
            .run(name, account, now - hour)
        }
    }
    const count = async (): Promise<[rows: number, reads: number]> => {
      reads = 0
      const rows = await pools.spendSource().rows(Date.UTC(2026, 11, 1), now)
      return [rows.length, reads]
    }
    add(1)
    const [few, first] = await count()
    // Two machines with a price and three snapshots.
    assert.equal(few, 5)
    assert(first > 0)
    add(99)
    assert.deepEqual(await count(), [500, first])
  })

  it('U7 splits each pool machine between the projects whose stages ran on it, by one statement that scans no stage or run', () => {
    const hour = 3_600_000
    const dec = Date.UTC(2026, 11, 1)
    const at = (hours: number): number => dec + hours * hour
    const now = at(24)
    const db = new MasterDatabase(new DatabaseSync(':memory:'), () => now).db
    const pools = new Pools({
      master: { db, now: () => now },
      registry: {},
      setting: () => ({ monthlyBudget: 100, pools: [] }),
      accountKey: () => undefined,
      busy: () => false,
      masterId: 'abc',
    } as unknown as PoolsOptions)
    for (const [id, slug] of [
      [1, 'web'],
      [2, 'app'],
    ])
      db.prepare(
        "INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,created_at) VALUES(?,?,'P','https://example.test/p.git','pipeline',60,0)",
      ).run(id!, slug!)
    /** A machine alive from one hour to another; none is still alive. */
    const machine = (
      id: number,
      from: number,
      to: number | null,
      browsers = 0,
    ): void => {
      db.prepare(
        "INSERT INTO cloud_machines(id,pool,account,state,size,fingerprint,created_at,destroyed_at,browsers) VALUES(?,'linux','do','ready','s',?,?,?,?)",
      ).run(id, `fp-${id}`, at(from), to == null ? null : at(to), browsers)
    }
    let runs = 0
    /** A run's stage on a machine; answers the run. */
    const stage = (
      on: number,
      project: 1 | 2,
      from: number,
      to: number | null,
      reused = 0,
    ): string => {
      const id = `job-${++runs}`
      db.prepare(
        "INSERT INTO jobs(id,project_id,number,branch,trigger,status,created,request) VALUES(?,?,?,'master','request','succeeded',0,'{}')",
      ).run(id, project, runs)
      db.prepare(
        "INSERT INTO job_stages(job_id,name,position,kind,status,worker,started,finished,reused) VALUES(?,'build',0,'stage','succeeded',?,?,?,?)",
      ).run(id, `fp-${on}`, at(from), to == null ? null : at(to), reused)
      return id
    }
    // 1: one stage for half its life. 2: two projects in turn.
    machine(1, 0, 4)
    stage(1, 1, 0, 2)
    machine(2, 0, 10)
    stage(2, 1, 0, 2)
    stage(2, 2, 2, 7)
    // 3: two stages side by side, 8 hours of them in its 5.
    machine(3, 0, 5)
    stage(3, 1, 0, 5)
    stage(3, 2, 0, 3)
    // 4: alive, with a stage still running. 5: both began before the month.
    machine(4, 14, null)
    stage(4, 1, 19, null)
    machine(5, -10, 10)
    stage(5, 2, -5, 5)
    // 6: its run was deleted. 7: a browser pool's. 8: gone before the month.
    machine(6, 0, 4)
    const deleted = stage(6, 1, 0, 4)
    db.prepare('DELETE FROM job_stages WHERE job_id=?').run(deleted)
    db.prepare('DELETE FROM jobs WHERE id=?').run(deleted)
    machine(7, 0, 4, 1)
    machine(8, -9, -1)
    stage(8, 1, -9, -1)
    const shares = (): Record<string, Record<string, number>> =>
      Object.fromEntries(
        [...pools.projectShares(dec, now)].map(([id, projects]) => [
          id,
          Object.fromEntries(projects),
        ]),
      )
    const expected = {
      1: { web: 0.5 },
      2: { web: 0.2, app: 0.5 },
      3: { web: 5 / 8, app: 3 / 8 },
      4: { web: 0.5 },
      5: { app: 0.5 },
    }
    assert.deepEqual(shares(), expected)
    // Restarted twice from a later stage: each copy says it was reused.
    stage(1, 1, 0, 2, 1)
    stage(1, 1, 0, 2, 1)
    assert.deepEqual(shares(), expected)
    // A machine's parts add up to what it cost.
    for (const by of pools.projectShares(dec, now).keys()) {
      const answer = spendReport(
        [
          {
            kind: 'pools',
            owner: 'pool linux',
            poolMachine: by,
            hours: 7,
            dollars: 3.7,
          },
        ],
        'project',
        {
          month: '2026-12',
          shares: pools.projectShares(dec, now),
          nameOf: (owner) => owner,
        },
      )
      const sum = (field: 'dollars' | 'hours'): number =>
        answer.rows.reduce((total, row) => total + row[field], 0)
      assert(Math.abs(sum('dollars') - 3.7) < 1e-5)
      assert(Math.abs(sum('hours') - 7) < 1e-5)
    }
    // One statement, for these machines and for 40 more.
    const prepare = db.prepare.bind(db)
    const count = (): number => {
      let statements = 0
      db.prepare = ((sql: string) => {
        statements++
        return prepare(sql)
      }) as typeof db.prepare
      try {
        pools.projectShares(dec, now)
      } finally {
        db.prepare = prepare
      }
      return statements
    }
    assert.equal(count(), 1)
    for (let id = 9; id < 49; id++) {
      machine(id, 0, 4)
      stage(id, 1, 0, 1)
    }
    assert.equal(count(), 1)
    assert.equal(pools.projectShares(dec, now).size, 45)
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${PROJECT_TIME_SQL}`)
      .all(dec, now)
      .map((row) => String(row.detail))
    assert(
      plan.some((detail) =>
        detail.startsWith('SEARCH s USING INDEX job_stages_worker (worker=?'),
      ),
      plan.join('\n'),
    )
    assert(
      plan.every((detail) => !/SCAN (s|j|p)\b/.test(detail)),
      plan.join('\n'),
    )
  })

  it('U3.9 a $0 budget is spent before any pass: budgetReason() and notice() answer the one sentence', () => {
    const zero = make({ monthlyBudget: 0, pools: [] }, 0, false)
    assert.equal(
      zero.pools.budgetReason(),
      'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
    )
    assert.equal(
      zero.pools.notice(),
      'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
    )
    assert.deepEqual(zero.pools.demand('linux-cloud'), undefined)
    const open = make({ monthlyBudget: 1, pools: [] }, 0, false)
    assert.equal(open.pools.budgetReason(), undefined)
    assert.equal(open.pools.notice(), undefined)
    assert.equal(zero.asked() + open.asked(), 0)
  })

  /** Pools whose spend is one test source's, on a clock the test moves. */
  const measured = (
    start: number,
  ): {
    pools: Pools
    clock: { now: number }
    setting: { monthlyBudget: number; pools: [] }
    spend: CloudSpend
    /** What the source answers for the month so far, and up to day 11. */
    dollars: { now: number; early: number }
    broken: { now?: Error; early?: Error }
    /** The `end` of each read. */
    ends: number[]
    logs: string[]
  } => {
    const clock = { now: start }
    const setting = { monthlyBudget: 100, pools: [] as [] }
    const dollars = { now: 0, early: 0 }
    const broken: { now?: Error; early?: Error } = {}
    const ends: number[] = []
    const logs: string[] = []
    const spend = new CloudSpend({ now: (): number => clock.now })
    spend.register({
      kind: 'testMachines',
      spends: () => true,
      rows: async (_start, end) => {
        await Promise.resolve()
        ends.push(end)
        const which = end === clock.now ? 'now' : 'early'
        const error = broken[which]
        if (error != null) throw error
        return [
          {
            kind: 'testMachines',
            account: 'do',
            category: 'testMachines',
            owner: 'key:k1',
            dollars: dollars[which],
          },
        ]
      },
    })
    const pools = new Pools({
      master: new MasterDatabase(new DatabaseSync(':memory:'), () => clock.now),
      registry: {},
      setting: () => setting,
      accountKey: () => undefined,
      busy: () => false,
      masterId: 'abc',
      spend,
      log: (line: string) => logs.push(line),
    } as unknown as PoolsOptions)
    return { pools, clock, setting, spend, dollars, broken, ends, logs }
  }
  const HOUR = 3_600_000

  it('U2 warns once at a time as spend passes 50%, 80%, 95% and the budget, then not in the next month, and falls back when the budget is raised', async () => {
    const m = measured(Date.UTC(2026, 11, 5))
    const pass = async (
      dollars: number,
    ): Promise<[number | undefined, string | undefined]> => {
      m.dollars.now = dollars
      await m.pools.tick()
      return [
        m.pools.budgetLevel(),
        /past \d+%|is spent(?=\. )/.exec(m.pools.notice() ?? '')?.[0],
      ]
    }
    assert.deepEqual(await pass(49), [undefined, undefined])
    assert.equal(m.pools.notice(), undefined)
    assert.deepEqual(await pass(50), [50, 'past 50%'])
    assert.deepEqual(await pass(80), [80, 'past 80%'])
    assert.deepEqual(await pass(95), [95, 'past 95%'])
    assert.equal(
      m.pools.notice(),
      'Cloud spend this month is $95.00 of the $100 budget, past 95%; at this rate it is spent on 2026-12-05 (UTC)',
    )
    assert.deepEqual(await pass(100), [100, 'is spent'])
    // A raise is read at once, without a pass.
    m.setting.monthlyBudget = 120
    assert.equal(m.pools.budgetLevel(), 80)
    m.setting.monthlyBudget = 1000
    assert.equal(m.pools.budgetLevel(), undefined)
    assert.equal(m.pools.notice(), undefined)
    m.setting.monthlyBudget = 100
    m.clock.now = Date.UTC(2027, 0, 1, 1)
    assert.deepEqual(await pass(1), [undefined, undefined])
    assert.equal(m.pools.notice(), undefined)
    assert.deepEqual(m.logs, [])
  })

  it('U16 says which month the standing warning is for, with its level and the notice’s text; nothing while the spend cannot be read', async () => {
    const m = measured(Date.UTC(2026, 11, 5))
    await m.pools.tick()
    assert.deepEqual(m.pools.budgetStanding(), { at: Date.UTC(2026, 11, 5) })
    for (const [dollars, level] of [
      [80, 80],
      [100, 100],
    ] as const) {
      m.dollars.now = dollars
      await m.pools.tick()
      // The month has turned and no pass has read the new one yet.
      m.clock.now = Date.UTC(2027, 0, 1)
      assert.deepEqual(m.pools.budgetStanding(), {
        at: Date.UTC(2026, 11, 5),
        warning: { level, text: m.pools.notice() },
      })
      m.clock.now = Date.UTC(2026, 11, 5)
    }
    m.broken.now = new Error('the meter is down')
    await m.pools.tick()
    assert.equal(m.pools.budgetStanding(), undefined)
    // A $0 budget is spent before any pass.
    const zero = measured(Date.UTC(2026, 11, 5))
    zero.setting.monthlyBudget = 0
    assert.equal(zero.pools.budgetStanding()?.warning?.level, 100)
  })

  it('U4 a spent budget’s reason is the same text at every pass of a month, dated by the month that was measured', async () => {
    const m = measured(Date.UTC(2026, 11, 20))
    const reasons = new Set<string | undefined>()
    for (const dollars of [100, 104, 130]) {
      m.dollars.now = dollars
      m.clock.now += 24 * HOUR
      await m.pools.tick()
      reasons.add(m.pools.budgetReason())
      reasons.add(m.pools.notice())
    }
    // The month has turned and no pass has read the new one yet.
    m.clock.now = Date.UTC(2027, 0, 1, 1)
    reasons.add(m.pools.budgetReason())
    assert.deepEqual(
      [...reasons],
      [
        'The monthly cloud budget of $100 is spent. It resets on 2027-01-01 at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget',
      ],
    )
    await m.pools.tick()
    assert.equal(
      m.pools.budgetReason(),
      'The monthly cloud budget of $100 is spent. It resets on 2027-02-01 at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget',
    )
  })

  it('U5 sums the month up from the last pass, without reservations or a read of its own; nothing before a pass, at $0 spent, or while it cannot be read', async () => {
    const m = measured(Date.UTC(2026, 11, 5))
    assert.equal(m.pools.budgetSummary(), undefined)
    await m.pools.tick()
    assert.equal(m.pools.budgetSummary(), undefined)
    m.dollars.now = 45
    m.spend.reserve('testMachines', 55)
    await m.pools.tick()
    const reads = m.ends.length
    assert.equal(
      m.pools.budgetSummary(),
      '$45.00 of $100 spent this month, $55.00 left',
    )
    assert.equal(m.ends.length, reads)
    m.broken.now = new Error('the meter is down')
    await m.pools.tick()
    assert.equal(m.pools.budgetSummary(), undefined)
  })

  it('U3 the spend is pending until the first pass has read it or failed to, and never again', async () => {
    const m = measured(Date.UTC(2026, 11, 5))
    m.dollars.now = 80
    assert.equal(m.pools.budgetPending(), true)
    assert.equal(m.pools.budgetLevel(), undefined)
    await m.pools.tick()
    assert.equal(m.pools.budgetPending(), false)
    assert.equal(m.pools.budgetLevel(), 80)
    m.broken.now = new Error('the meter is down')
    await m.pools.tick()
    assert.equal(m.pools.budgetPending(), false)
    // A first read that fails is no longer pending either.
    const failing = measured(Date.UTC(2026, 11, 5))
    failing.broken.now = new Error('the meter is down')
    await failing.pools.tick()
    assert.equal(failing.pools.budgetPending(), false)
    assert.equal(failing.pools.budgetLevel(), undefined)
  })

  it('U2 a threshold only a reservation passes closes the budget but shows no warning and no level', async () => {
    const m = measured(Date.UTC(2026, 11, 5))
    m.dollars.now = 45
    m.spend.reserve('testMachines', 55)
    await m.pools.tick()
    assert.equal(
      m.pools.budgetReason(),
      'The monthly cloud budget of $100 is spent. It resets on 2027-01-01 at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget',
    )
    assert.equal(m.pools.notice(), undefined)
    assert.equal(m.pools.budgetLevel(), undefined)
    assert.equal(m.pools.spentDollars(), 100)
    m.dollars.now = 96
    await m.pools.tick()
    assert.equal(m.pools.budgetLevel(), 95)
    assert.match(m.pools.notice()!, /^Cloud spend this month is \$96\.00 /)
    assert.notEqual(m.pools.budgetReason(), undefined)
  })

  it('U2 reads the first ten days’ spend once a month after them, which keeps a 50% warning reached in them', async () => {
    const day11 = Date.UTC(2026, 11, 11)
    const m = measured(day11 - 1)
    m.dollars.now = 60
    const early = (): number[] => m.ends.filter((end) => end !== m.clock.now)
    await m.pools.tick()
    assert.equal(m.pools.budgetLevel(), 50)
    assert.deepEqual(early(), [])
    m.clock.now = day11 + HOUR
    m.dollars.early = 55
    m.ends.length = 0
    await m.pools.tick()
    assert.deepEqual(m.ends, [m.clock.now, day11])
    assert.equal(m.pools.budgetLevel(), 50)
    await m.pools.tick()
    await m.pools.tick()
    assert.deepEqual(early(), [day11])
    // A higher budget is judged by the same ten days.
    m.setting.monthlyBudget = 120
    assert.equal(m.pools.budgetLevel(), undefined)
    m.setting.monthlyBudget = 100
    // The next month asks for its own.
    m.clock.now = Date.UTC(2027, 0, 5)
    m.dollars.now = 10
    m.ends.length = 0
    await m.pools.tick()
    assert.deepEqual(early(), [])
    m.clock.now = Date.UTC(2027, 0, 12)
    m.dollars.now = 60
    m.dollars.early = 40
    m.ends.length = 0
    await m.pools.tick()
    await m.pools.tick()
    assert.deepEqual(early(), [Date.UTC(2027, 0, 11)])
    assert.equal(m.pools.budgetLevel(), undefined)
  })

  it('U2 keeps a standing 50% warning while the first ten days’ spend is being read', async () => {
    const m = measured(Date.UTC(2026, 11, 11) - 1)
    m.dollars.now = 60
    m.dollars.early = 60
    await m.pools.tick()
    m.clock.now += HOUR
    const { until } = m.spend
    const seen: Array<number | undefined> = []
    m.spend.until = async (end): Promise<number> => {
      seen.push(m.pools.budgetLevel())
      return await until.call(m.spend, end)
    }
    await m.pools.tick()
    assert.deepEqual(seen, [50])
    assert.equal(m.pools.budgetLevel(), 50)
  })

  it('U2 a failed read of the first ten days closes no budget, is logged once, and is tried again; a failed pass does not try it', async () => {
    const day11 = Date.UTC(2026, 11, 11)
    const m = measured(day11 + HOUR)
    m.dollars.now = 60
    m.dollars.early = 60
    m.broken.early = new Error('no prices')
    for (let n = 0; n < 4; n++) await m.pools.tick()
    assert.equal(m.pools.budgetReason(), undefined)
    assert.equal(m.pools.notice(), undefined)
    assert.equal(m.pools.budgetLevel(), undefined)
    assert.equal(m.ends.filter((end) => end === day11).length, 4)
    assert.deepEqual(m.logs, [
      'Whether half the cloud budget was spent by day 10 cannot be told: The cloud spend of testMachines (no prices) could not be read',
    ])
    // The pass's own read fails: the budget closes, and nothing else is read.
    m.broken.now = new Error('the meter is down')
    m.ends.length = 0
    await m.pools.tick()
    assert.deepEqual(m.ends, [m.clock.now])
    assert.match(m.pools.notice()!, /cannot be checked/)
    assert.equal(m.pools.budgetLevel(), undefined)
    delete m.broken.now
    delete m.broken.early
    await m.pools.tick()
    assert.equal(m.pools.budgetLevel(), 50)
    assert.equal(m.logs.length, 2)
  })

  it('U2 without other sources, the pools’ own spend decides the first ten days too', async () => {
    const start = Date.UTC(2026, 11, 1)
    const clock = { now: Date.UTC(2026, 11, 13) }
    const master = new MasterDatabase(
      new DatabaseSync(':memory:'),
      () => clock.now,
    )
    const pools = new Pools({
      master,
      registry: {},
      setting: () => ({
        monthlyBudget: 100,
        pools: [{ ...pool, account: 'do' }],
      }),
      accountKey: () => 'key',
      provider: () => ({
        priceHourly: async (): Promise<number> => await Promise.resolve(1),
        machines: async (): Promise<[]> => await Promise.resolve([]),
        snapshots: async (): Promise<[]> => await Promise.resolve([]),
        ensureFirewall: async (): Promise<void> => await Promise.resolve(),
      }),
      busy: () => false,
      masterId: 'abc',
    } as unknown as PoolsOptions)
    // $1 an hour for 60 hours, all before day 10.
    master.db
      .prepare(
        "INSERT INTO cloud_machines(pool,account,state,size,created_at,destroyed_at) VALUES('linux-cloud','do','destroyed','s',?,?)",
      )
      .run(start, start + 60 * HOUR)
    await pools.tick()
    assert.equal(pools.spentDollars(), 60)
    assert.equal(pools.budgetLevel(), 50)
  })

  it("drops last month's budget notice when nothing spends this month and there is no pool", async () => {
    let now = Date.UTC(2026, 10, 30, 23)
    const spend = new CloudSpend({ now: (): number => now })
    const master = new MasterDatabase(new DatabaseSync(':memory:'), () => now)
    const pools = new Pools({
      master,
      registry: {},
      setting: () => ({ monthlyBudget: 100, pools: [] }),
      accountKey: () => undefined,
      busy: () => false,
      masterId: 'abc',
      spend,
    } as unknown as PoolsOptions)
    spend.register(pools.spendSource())
    // Last month's machines were all destroyed before the 1st.
    const destroyedAt = Date.UTC(2026, 10, 30, 23, 30)
    const broken: { error?: Error } = {}
    spend.register({
      kind: 'testMachines',
      spends: (start) => destroyedAt > start,
      rows: async () => {
        await Promise.resolve()
        if (broken.error != null) throw broken.error
        return [
          {
            kind: 'testMachines',
            account: 'do',
            category: 'testMachines',
            owner: 'key:k1',
            dollars: 100,
          },
        ]
      },
    })
    await pools.tick()
    assert.equal(
      pools.notice(),
      'The monthly cloud budget of $100 is spent. It resets on 2026-12-01 at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget',
    )
    now = Date.UTC(2026, 11, 1, 1)
    await pools.tick()
    assert.equal(pools.notice(), undefined)
    // Nothing spending is known, not pending.
    assert.equal(pools.spentDollars(), undefined)
    assert.equal(pools.budgetPending(), false)
    // So does last month's failure to read the spend.
    now = Date.UTC(2026, 10, 30, 23, 45)
    broken.error = new Error('DigitalOcean is down')
    await pools.tick()
    assert.match(pools.notice() ?? '', /cannot be checked/)
    now = Date.UTC(2026, 11, 1, 1)
    await pools.tick()
    assert.equal(pools.notice(), undefined)
  })

  it('refuses to grow a pool when test machines alone spent the budget', async () => {
    const { pools } = make({ monthlyBudget: 50, pools: [pool] }, 50, true)
    await pools.tick()
    assert.deepEqual(pools.demand('linux-cloud'), {
      pool: 'linux-cloud',
      skipped: [],
      reason:
        'The monthly cloud budget of $50 is spent. It resets on 2027-01-01 at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget',
      serving: false,
    })
    assert.equal(await pools.spend(), 0)
  })

  it('refuses to grow a pool while a spend source cannot be read, and grows again once it can', async () => {
    // Read, the pools' $40 and the machines' $20 are past the $50 budget.
    const broken: { error?: Error } = {
      error: new Error('DigitalOcean has no size s-retired'),
    }
    const { pools } = make(
      { monthlyBudget: 50, pools: [pool] },
      20,
      true,
      broken,
    )
    await pools.tick()
    const closed =
      'The monthly cloud budget cannot be checked: The cloud spend of pools (DigitalOcean has no size s-retired) could not be read'
    assert.deepEqual(pools.demand('linux-cloud'), {
      pool: 'linux-cloud',
      skipped: [],
      reason: closed,
      serving: false,
    })
    assert.equal(pools.notice(), closed)
    delete broken.error
    await pools.tick()
    assert.deepEqual(pools.demand('linux-cloud'), {
      pool: 'linux-cloud',
      skipped: [],
      reason:
        'The monthly cloud budget of $50 is spent. It resets on 2027-01-01 at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget',
      serving: false,
    })
    // Under budget once read, it no longer refuses for the budget.
    const read = make({ monthlyBudget: 100, pools: [pool] }, 20, true, {})
    await read.pools.tick()
    assert.doesNotMatch(
      read.pools.demand('linux-cloud')?.reason ?? '',
      /budget/,
    )
  })
})

describe('Pools and Device Farm in the one cloud budget', function () {
  this.timeout(60_000)
  let f: DeviceFarmMaster | undefined
  afterEach(async () => {
    await f?.close()
    f = undefined
  })
  /** A Device Farm session this month on an account, closed after `minutes` at `price`, or running since `minutes` ago. */
  const session = (
    ref: string,
    minutes: number,
    price: number,
    running = false,
  ): void => {
    const now = f!.now()
    f!.master.database.db
      .prepare(
        running
          ? "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,price_per_minute) VALUES(?,'df','df-1','Pixel','ANDROID',?,?)"
          : "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,released_at,metered_minutes,total_minutes,price_per_minute) VALUES(?,'df','df-1','Pixel','ANDROID',?,?,?,?,?)",
      )
      .run(
        ...((running
          ? [ref, now - minutes * MINUTE, price]
          : [
              ref,
              now - minutes * MINUTE - MINUTE,
              now - MINUTE,
              minutes,
              minutes,
              price,
            ]) as [string, number, number]),
      )
  }
  const budget = async (dollars: number): Promise<void> => {
    await f!.master.settings.set(admin, 'cloud', {
      ...(f!.master.settings.value('cloud') ?? {}),
      monthlyBudget: dollars,
    })
  }

  it('U11.13 a Device Farm account’s own cap, spent, never moves budgetReason() or the instance budget’s notice', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    const { master } = f
    await master.changeDeviceFarm(admin, {
      account: 'df',
      limits: { df: { monthlyBudget: 1 } },
    })
    await budget(100)
    session('arn:capped', 4, 0.5)
    await master.pools.tick()
    assert.equal(await master.cloudSpend.total(f.now()), 2)
    assert.equal(master.pools.budgetReason(), undefined)
    assert.equal(master.pools.notice(), undefined)
    assert(
      !master
        .notices()
        .some((notice) => /monthly cloud budget .* is spent/.test(notice)),
      master.notices().join('; '),
    )
  })

  it('U11.14 Device Farm dollars join the one cloud spend, a running session for its minutes so far, priced with no pool at all; the 80% notice and budgetReason() count them', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    const { master } = f
    const pools = master.pools
    const spent = async (): Promise<number> =>
      await master.cloudSpend.total(f!.now())
    assert.equal(await spent(), 0)
    session('arn:closed', 4, 0.5)
    assert.equal(await spent(), 2)
    session('arn:running', 2, 1, true)
    const running = await spent()
    assert(running > 3.9 && running < 4.2, String(running))
    // No pool and no account a pool uses: the pass prices this month's
    // Device Farm sessions, even before Device Farm is on.
    assert.equal(pools.pools().length, 0)
    await pools.tick()
    assert.equal(
      pools.spentDollars() != null,
      true,
      'sessions this month are priced',
    )
    await master.changeDeviceFarm(admin, { account: 'df' })
    await budget(5)
    await pools.tick()
    assert.match(
      pools.notice() ?? '',
      /^Cloud spend this month is \$4\.\d\d of the \$5 budget, past 80%; at this rate it /,
    )
    assert.equal(pools.budgetReason(), undefined)
    await budget(4)
    await pools.tick()
    assert.equal(pools.budgetReason(), budgetSpent(4, f.now()))
    assert(master.notices().includes(budgetSpent(4, f.now())))
  })

  it('U11.14b a Device-Farm-only master’s spend is this month’s once the month turns, with Device Farm off and no session yet', async () => {
    f = await deviceFarmMaster({ noEngine: true })
    const pools = f.master.pools
    session('arn:closed', 4, 1)
    await budget(4)
    await pools.tick()
    assert.equal(pools.budgetReason(), budgetSpent(4, f.now()))
    f.advance(monthEnd(f.now()) - f.now() + MINUTE)
    await pools.tick()
    // Nothing spends this month: last month's figure and refusal go.
    assert.equal(pools.spentDollars(), undefined)
    assert.equal(pools.budgetReason(), undefined)
  })

  it('U11.15 crossing the budget closes Device Farm’s gate on the engine, and a raised budget opens it', async () => {
    f = await deviceFarmMaster()
    const { master } = f
    await master.changeDeviceFarm(admin, { account: 'df' })
    await until(() => fakeCloudPushes(f!.home).length === 1, 10_000, 'the push')
    session('arn:big', 10, 1)
    await budget(5)
    await master.pools.tick()
    await until(() => fakeCloudPushes(f!.home).length === 2)
    assert.deepEqual(fakeCloudPushes(f.home)[1]!.body, {
      open: false,
      reason: budgetSpent(5, f.now()),
    })
    await budget(50)
    await until(() => fakeCloudPushes(f!.home).length === 3)
    assert.deepEqual(fakeCloudPushes(f.home)[2]!.body, { open: true })
  })

  it('U11.16 an account’s own cap never changes budgetReason() nor a pool’s demand', async () => {
    const cloud = new FakeCloud(root())
    f = await deviceFarmMaster({
      noEngine: true,
      master: {
        cloud: {
          provider: () => cloud,
          tickMs: 3_600_000,
          publicAddress: async (): Promise<undefined> => undefined,
        },
      },
    })
    const { master } = f
    await master.changeDeviceFarm(admin, {
      account: 'df',
      limits: { df: { monthlyBudget: 1 } },
    })
    session('arn:capped', 10, 1)
    await master.settings.set(admin, 'cloud', {
      ...(master.settings.value('cloud') ?? {}),
      pools: [
        {
          name: 'linux-cloud',
          type: 'linux-cloud',
          account: 'do',
          region: 'nyc3',
          size: 's-1vcpu-1gb',
          image: 'ubuntu-24-04-x64',
        },
      ],
    })
    await master.pools.tick()
    assert.equal(master.pools.budgetReason(), undefined)
    assert.equal(
      master.deviceFarm.budgetFor('df').reason,
      'Device Farm account df has spent its monthly cap of $1',
    )
    const answer = master.pools.demand('linux-cloud')
    assert.notEqual(answer, undefined)
    assert.doesNotMatch(answer!.reason, /cap|budget/)
  })
})

describe('A deleted pool', () => {
  const kept = {
    name: 'kept',
    type: 'linux-cloud',
    provider: 'digitalocean' as const,
    account: 'do',
    region: 'nyc3',
    size: 's-1vcpu-1gb',
    image: 'ubuntu-24-04-x64',
    labels: [],
    maxNodes: 1,
    slots: 1,
    ttlMinutes: 10,
    maxHoursPerNode: 4,
  }
  const rig = (deleteFails?: {
    error?: Error
  }): {
    pools: Pools
    master: MasterDatabase
    setting: CloudSetting
    snapshots: string[]
    deleted: string[]
    destroyed: string[]
    clock: { now: number }
    hidden: { value: boolean }
    busy: Set<string>
    machine: (
      pool: string,
      account?: string,
      state?: string,
      image?: string,
    ) => number
    snapshot: (
      pool: string,
      account: string | null,
      id: string,
      image?: string,
    ) => number
    destroyFails: Map<string, Error>
    readonly destroyCalls: number
    logs: string[]
    machineError: (id: number) => string | null
    live: () => Array<{ pool: string; provider_id: string }>
  } => {
    const clock = { now: Date.UTC(2026, 11, 12) }
    const master = new MasterDatabase(
      new DatabaseSync(':memory:'),
      () => clock.now,
    )
    const setting: CloudSetting = { monthlyBudget: 100, pools: [] }
    const snapshots: string[] = []
    const deleted: string[] = []
    const destroyed: string[] = []
    const hidden = { value: false }
    const busy = new Set<string>()
    const destroyFails = new Map<string, Error>()
    const logs: string[] = []
    let destroyCalls = 0
    const provider = {
      powerOff: async () => await Promise.resolve(),
      snapshot: async (id: string, name: string) => {
        snapshots.push(id)
        return await Promise.resolve({ id: `snap-${name}`, sizeGb: 1 })
      },
      deleteSnapshot: async (id: string) => {
        await Promise.resolve()
        if (deleteFails?.error != null) throw deleteFails.error
        deleted.push(id)
      },
      destroy: async (id: string) => {
        destroyCalls++
        await Promise.resolve()
        const failure = destroyFails.get(id)
        if (failure != null) throw failure
        destroyed.push(id)
      },
      priceHourly: async () => await Promise.resolve(0),
    } as unknown as CloudProvider
    const pools = new Pools({
      master,
      masterId: 'abc',
      registry: {
        link: (): { request: () => Promise<unknown> } => ({
          request: async () =>
            await Promise.resolve({ removed: [], remaining: [] }),
        }),
        get: () => undefined,
        remove: () => undefined,
      },
      setting: () => setting,
      accountKey: (account: string) =>
        hidden.value ? undefined : `token-${account}`,
      provider: () => provider,
      busy: (fingerprint: string) => busy.has(fingerprint),
      log: (line: string) => logs.push(line),
    } as unknown as PoolsOptions)
    let machines = 0
    const machine = (
      pool: string,
      account = 'do',
      state = 'ready',
      image?: string,
    ): number => {
      machines++
      return Number(
        master.db
          .prepare(
            "INSERT INTO cloud_machines(pool,account,provider_id,fingerprint,size,state,image,created_at,ready_at) VALUES(?,?,?,?,'s-1vcpu-1gb',?,?,?,?)",
          )
          .run(
            pool,
            account,
            machines === 1 ? `vm-${pool}` : `vm-${pool}-${machines}`,
            `fp-${pool}-${machines}`,
            state,
            image ?? null,
            clock.now,
            clock.now,
          ).lastInsertRowid,
      )
    }
    const snapshot = (
      pool: string,
      account: string | null,
      id: string,
      image?: string,
    ): number =>
      Number(
        master.db
          .prepare(
            "INSERT INTO cloud_snapshots(pool,account,provider_id,size_gb,version,image,created_at) VALUES(?,?,?,1,'2.7.0',?,?)",
          )
          .run(pool, account, id, image ?? null, clock.now).lastInsertRowid,
      )
    const live = (): Array<{ pool: string; provider_id: string }> =>
      master.db
        .prepare(
          'SELECT pool,provider_id FROM cloud_snapshots WHERE deleted_at IS NULL ORDER BY id',
        )
        .all()
        .map((row) => ({ ...row })) as Array<{
        pool: string
        provider_id: string
      }>
    return {
      pools,
      master,
      setting,
      snapshots,
      deleted,
      destroyed,
      clock,
      hidden,
      busy,
      machine,
      snapshot,
      live,
      destroyFails,
      get destroyCalls(): number {
        return destroyCalls
      },
      logs,
      machineError: (id: number): string | null =>
        (
          master.db
            .prepare('SELECT error FROM cloud_machines WHERE id=?')
            .get(id) as { error: string | null } | undefined
        )?.error ?? null,
    }
  }

  it('retires its machines without a snapshot, then deletes its snapshots once they are gone', async () => {
    const r = rig()
    r.setting.pools.push(kept)
    r.machine('gone')
    r.snapshot('gone', 'do', 'snap-gone')
    r.snapshot('kept', 'do', 'snap-kept')
    // While a machine of the pool is left, its snapshot stays.
    await r.pools.tick()
    assert.deepEqual(r.snapshots, [])
    assert.deepEqual(r.destroyed, ['vm-gone'])
    assert.deepEqual(r.pools.machines(), [])
    assert.deepEqual(r.deleted, [])
    await r.pools.tick()
    assert.deepEqual(r.deleted, ['snap-gone'])
    // A pool still in the setting keeps its snapshot.
    assert.deepEqual(r.live(), [{ pool: 'kept', provider_id: 'snap-kept' }])
    await r.pools.tick()
    assert.deepEqual(r.deleted, ['snap-gone'])
  })

  it('deletes the last pool’s snapshots when no pool and no machine is left', async () => {
    const r = rig()
    r.snapshot('gone', 'do', 'snap-gone')
    // A row from before accounts names no provider: it is left alone.
    r.snapshot('older', null, 'snap-older')
    await r.pools.tick()
    assert.deepEqual(r.deleted, ['snap-gone'])
    assert.deepEqual(r.live(), [{ pool: 'older', provider_id: 'snap-older' }])
  })

  it('still snapshots a machine of a pool that is there', async () => {
    const r = rig()
    r.setting.pools.push(kept)
    const id = r.machine('kept')
    const [row] = r.pools.machines()
    assert.equal(row!.id, id)
    await r.pools.retire(row!, 'Idle for 10 minutes')
    assert.deepEqual(r.snapshots, ['vm-kept'])
    assert.equal(r.live().length, 1)
    assert.equal(r.live()[0]!.pool, 'kept')
  })

  it('snapshots no machine of an earlier image or account, and keeps the pool’s own snapshot', async () => {
    const r = rig()
    r.setting.pools.push({ ...kept, image: 'debian-13-x64' })
    r.snapshot('kept', 'do', 'snap-new', 'debian-13-x64')
    const older = r.machine('kept', 'do', 'ready', 'ubuntu-24-04-x64')
    const moved = r.machine('kept', 'do-old', 'ready', 'debian-13-x64')
    const rows = new Map(r.pools.machines().map((row) => [row.id, row]))
    await r.pools.retire(rows.get(older)!, 'Idle for 10 minutes')
    await r.pools.retire(rows.get(moved)!, 'Idle for 10 minutes')
    assert.deepEqual(r.snapshots, [])
    assert.deepEqual(r.deleted, [])
    assert.deepEqual(r.destroyed, ['vm-kept', 'vm-kept-2'])
    assert.deepEqual(
      r.live().map((row) => row.provider_id),
      ['snap-new'],
    )
    // A machine of the pool's image replaces only that image's snapshot.
    r.snapshot('kept', 'do', 'snap-old', 'ubuntu-24-04-x64')
    const current = r.machine('kept', 'do', 'ready', 'debian-13-x64')
    const row = r.pools.machines().find((m) => m.id === current)!
    await r.pools.retire(row, 'Idle for 10 minutes')
    assert.deepEqual(r.snapshots, ['vm-kept-3'])
    assert.deepEqual(r.deleted, ['snap-new'])
    const left = r.live().map((m) => m.provider_id)
    assert.equal(left.length, 2)
    assert.equal(left[0], 'snap-old')
    assert.match(left[1]!, /^snap-.*-kept-/)
  })

  it('keeps a replaced snapshot whose delete failed at retire live, and the sweep deletes it', async () => {
    const answer: { error?: Error } = { error: new Error('Snapshot is locked') }
    const r = rig(answer)
    r.setting.pools.push({ ...kept, image: 'debian-13-x64' })
    r.snapshot('kept', 'do', 'snap-old', 'debian-13-x64')
    const id = r.machine('kept', 'do', 'ready', 'debian-13-x64')
    await r.pools.retire(
      r.pools.machines().find((m) => m.id === id)!,
      'Idle for 10 minutes',
    )
    assert.deepEqual(r.deleted, [])
    assert.deepEqual(r.live().map((m) => m.provider_id)[0], 'snap-old')
    assert.equal(r.live().length, 2)
    assert(
      r.logs.includes(
        'The kept snapshot snap-old was not deleted: Snapshot is locked',
      ),
    )
    // The sweep asks again an hour later, and keeps the newer one.
    delete answer.error
    r.clock.now += 3_600_001
    await r.pools.tick()
    assert.deepEqual(r.deleted, ['snap-old'])
    assert.equal(r.live().length, 1)
    assert.match(r.live()[0]!.provider_id, /^snap-.*-kept-/)
    assert(
      r.logs.includes(
        'Deleted the kept snapshot snap-old: a newer snapshot replaced it',
      ),
    )
  })

  it('asks again for an account not known now, at once after a transient failure, and an hour after any other', async () => {
    const r = rig()
    r.snapshot('gone', 'do', 'snap-gone')
    r.hidden.value = true
    await r.pools.tick()
    assert.equal(r.live().length, 1)
    r.hidden.value = false
    const failing = rig({ error: new ProviderError('Busy', 'rate') })
    failing.snapshot('gone', 'do', 'snap-gone')
    await failing.pools.tick()
    assert.equal(failing.live().length, 1)
    // A provider error that is not transient waits an hour.
    const refused: { error?: Error } = {
      error: new Error('Snapshot is locked'),
    }
    const final = rig(refused)
    final.snapshot('gone', 'do', 'snap-gone')
    await final.pools.tick()
    delete refused.error
    await final.pools.tick()
    assert.deepEqual(final.deleted, [])
    final.clock.now += 3_600_001
    await final.pools.tick()
    assert.deepEqual(final.deleted, ['snap-gone'])
    assert.deepEqual(final.live(), [])
    await r.pools.tick()
    assert.deepEqual(r.deleted, ['snap-gone'])
  })

  it('waits an hour after a VM host’s own refusal, and asks a dropped link’s account again next pass, once a pass', async () => {
    // A worker's answer that is a failure arrives as a LinkError too.
    const answer: { error?: Error } = {
      error: new LinkError('The VM host refused', 'failed'),
    }
    const r = rig(answer)
    r.snapshot('gone', 'do', 'snap-gone')
    await r.pools.tick()
    delete answer.error
    await r.pools.tick()
    assert.deepEqual(r.deleted, [])
    r.clock.now += 3_600_001
    await r.pools.tick()
    assert.deepEqual(r.deleted, ['snap-gone'])
    // A dropped link: the account's other snapshots wait for the next pass.
    const asked: string[] = []
    const dropped: { error?: Error } = {
      error: new LinkError('The link closed', 'closed'),
    }
    const d = rig(dropped)
    const provider = d.pools.providerOf('do')!
    const remove = provider.deleteSnapshot.bind(provider)
    provider.deleteSnapshot = async (id: string): Promise<void> => {
      asked.push(id)
      await remove(id)
    }
    d.snapshot('gone', 'do', 'snap-1')
    d.snapshot('gone', 'do', 'snap-2')
    await d.pools.tick()
    assert.deepEqual(asked, ['snap-1'])
    delete dropped.error
    await d.pools.tick()
    assert.deepEqual(d.deleted, ['snap-1', 'snap-2'])
  })

  it('deletes a moved pool’s snapshots on its old account once none of its machines there is left, and a retire there leaves them', async () => {
    const r = rig()
    r.setting.pools.push({ ...kept, account: 'do2' })
    r.snapshot('kept', 'do', 'snap-old-account', kept.image)
    const old = r.machine('kept', 'do')
    await r.pools.tick()
    assert.deepEqual(r.deleted, [])
    // A machine on the new account retires into a snapshot there, and the
    // old account's stays for the sweep.
    r.machine('kept', 'do2')
    const fresh = r.pools.machines().find((row) => row.account === 'do2')!
    await r.pools.retire(fresh, 'Idle for 10 minutes')
    assert.deepEqual(r.deleted, [])
    r.master.db
      .prepare(
        "UPDATE cloud_machines SET state='destroyed',destroyed_at=? WHERE id=?",
      )
      .run(r.clock.now, old)
    await r.pools.tick()
    assert.deepEqual(r.deleted, ['snap-old-account'])
    assert.deepEqual(
      r.live().map((row) => row.pool),
      ['kept'],
    )
  })

  it('deletes a snapshot of the pool’s earlier image at once, and keeps one of its image', async () => {
    const r = rig()
    r.setting.pools.push(kept)
    r.machine('kept')
    r.snapshot('kept', 'do', 'snap-earlier', 'debian-12-x64')
    r.snapshot('kept', 'do', 'snap-now', kept.image)
    await r.pools.tick()
    assert.deepEqual(r.deleted, ['snap-earlier'])
    assert.deepEqual(
      r.live().map((row) => row.provider_id),
      ['snap-now'],
    )
  })

  it('a VM host’s refusal of one stray holds up its others for the pass only, and is asked again a minute later', async () => {
    const r = rig()
    r.setting.pools.push(kept)
    r.machine('kept', 'do', 'retiring')
    r.machine('kept', 'do', 'retiring')
    r.destroyFails.set(
      'vm-kept',
      new ProviderError('vm-kept is still being made', 'unavailable', 'host'),
    )
    await r.pools.tick()
    assert.deepEqual(r.destroyed, [])
    assert.equal(r.destroyCalls, 1)
    r.destroyFails.delete('vm-kept')
    await r.pools.tick()
    assert.deepEqual(r.destroyed, ['vm-kept-2'])
    r.clock.now += 60_001
    await r.pools.tick()
    assert.deepEqual(r.destroyed, ['vm-kept-2', 'vm-kept'])
    // A dropped link holds up the account's other strays for the pass.
    const d = rig()
    d.setting.pools.push(kept)
    d.machine('kept', 'do', 'retiring')
    d.machine('kept', 'do', 'retiring')
    d.destroyFails.set(
      'vm-kept',
      new ProviderError('The link closed', 'unavailable'),
    )
    await d.pools.tick()
    assert.deepEqual(d.destroyed, [])
  })

  it('asks a VM host that keeps refusing one stray after 1, 2, 4 … minutes, then hourly, and records why', async () => {
    const r = rig()
    r.setting.pools.push(kept)
    const id = r.machine('kept', 'do', 'retiring')
    r.destroyFails.set(
      'vm-kept',
      new ProviderError('vm-kept is locked', 'unavailable', 'host'),
    )
    const asked: number[] = []
    const start = r.clock.now
    for (let minute = 0; minute <= 200; minute++) {
      r.clock.now = start + minute * 60_000 + 1
      const before = r.destroyCalls
      await r.pools.tick()
      if (r.destroyCalls > before) asked.push(minute)
    }
    assert.deepEqual(asked, [0, 1, 3, 7, 15, 31, 63, 123, 183])
    assert.equal(r.machineError(id), 'vm-kept is locked')
    assert.ok(
      r.logs.some((line) =>
        line.includes(
          `Machine ${id} was not destroyed: vm-kept is locked; asking again in an hour`,
        ),
      ),
    )
  })

  it('a VM host whose requests do not answer holds up no pass: the pass does the cloud account’s work, and the host runs one lane at a time', async () => {
    const r = rig()
    r.snapshot('gone', 'do', 'snap-do')
    r.snapshot('gone', 'host:fp', 'snap-host')
    let release = (): void => undefined
    const hung = new Promise<void>((resolve) => (release = resolve))
    let asked = 0
    const host = {
      deleteSnapshot: async (): Promise<void> => {
        asked++
        await hung
      },
    } as unknown as CloudProvider
    const providerOf = r.pools.providerOf.bind(r.pools)
    r.pools.providerOf = (account): CloudProvider | undefined =>
      account === 'host:fp' ? host : providerOf(account)
    const pass = async (): Promise<void> => {
      await (r.pools as unknown as { pass: () => Promise<void> }).pass()
    }
    await pass()
    assert.deepEqual(r.deleted, ['snap-do'])
    assert.equal(asked, 1)
    // The host's lane is still out: the next pass starts no other.
    await pass()
    assert.equal(asked, 1)
    release()
    await r.pools.settled()
    assert.deepEqual(r.live(), [])
  })

  it('pairs a VM host’s machines in the host’s own lane: a host whose calls hang holds up no pass and no other account’s pairing', async () => {
    const r = rig()
    // Both lost their pairing material (a restarted master), so each pass
    // discards them: the cloud one in the pass, the host's in its lane.
    const cloudId = r.machine('gone', 'do', 'pairing')
    const hostId = r.machine('gone', 'host:fp', 'pairing')
    let release = (): void => undefined
    const hung = new Promise<void>((resolve) => (release = resolve))
    const destroys: string[] = []
    const host = {
      destroy: async (id: string): Promise<void> => {
        destroys.push(id)
        await hung
      },
    } as unknown as CloudProvider
    const providerOf = r.pools.providerOf.bind(r.pools)
    r.pools.providerOf = (account): CloudProvider | undefined =>
      account === 'host:fp' ? host : providerOf(account)
    const pass = async (): Promise<void> => {
      await (r.pools as unknown as { pass: () => Promise<void> }).pass()
    }
    await pass()
    assert.deepEqual(r.destroyed, ['vm-gone'])
    assert.equal(
      r.pools.machines().find((row) => row.id === cloudId),
      undefined,
    )
    assert.deepEqual(destroys, ['vm-gone-2'])
    // The host's pairing lane is still out: the next pass starts no other.
    await pass()
    assert.deepEqual(destroys, ['vm-gone-2'])
    release()
    await r.pools.settled()
    assert.equal(
      r.pools.machines().find((row) => row.id === hostId),
      undefined,
    )
  })

  /** A rig whose machines' links and provider answers a test sets. */
  const stoppedRig = (): ReturnType<typeof rig> & {
    linked: Set<string>
    /** What the provider answers for a machine: its status, gone, or an error. */
    answers: Map<string, 'active' | 'new' | 'off' | 'gone' | Error>
    /** The machines asked for one at a time. */
    asks: string[]
    /** How often its machines were listed. */
    lists: { count: number; fails?: Error }
    ended: Array<[string, string]>
    minute: (count?: number) => Promise<void>
  } => {
    const r = rig()
    const linked = new Set<string>()
    const answers = new Map<string, 'active' | 'new' | 'off' | 'gone' | Error>()
    const asks: string[] = []
    const lists: { count: number; fails?: Error } = { count: 0 }
    const ended: Array<[string, string]> = []
    const options = (
      r.pools as unknown as {
        options: { registry: { link: unknown }; workerGone: unknown }
      }
    ).options
    options.registry.link = (fingerprint: string): unknown =>
      linked.has(fingerprint) ? {} : undefined
    options.workerGone = (fingerprint: string, reason: string): void => {
      ended.push([fingerprint, reason])
      r.busy.delete(fingerprint)
    }
    const get = async (id: string): Promise<unknown> => {
      asks.push(id)
      const answer = answers.get(id) ?? 'active'
      if (answer instanceof Error) throw answer
      return await Promise.resolve(
        answer === 'gone' ? undefined : { id, status: answer },
      )
    }
    /** The listing lacks what is gone, and what fails when asked for. */
    const list = async (): Promise<unknown[]> => {
      lists.count++
      if (lists.fails != null) throw lists.fails
      return await Promise.resolve(
        r.pools.machines().flatMap(({ provider_id: id }) => {
          const status = answers.get(id!) ?? 'active'
          return status === 'gone' || status instanceof Error
            ? []
            : [{ id, status, tags: [] }]
        }),
      )
    }
    const providerOf = r.pools.providerOf.bind(r.pools)
    r.pools.providerOf = (account): CloudProvider | undefined => {
      const provider = providerOf(account === 'host:fp' ? 'do' : account)
      return provider == null
        ? undefined
        : Object.assign(provider, { get, list })
    }
    return Object.assign(r, {
      linked,
      answers,
      asks,
      lists,
      ended,
      minute: async (count = 1): Promise<void> => {
        for (let i = 0; i < count; i++) {
          r.clock.now += 60_000
          await r.pools.tick()
        }
      },
    })
  }

  for (const account of ['do', 'host:fp'])
    it(`U23 drops a machine whose VM has stopped or gone from ${account}: two reads a minute apart, its stages ended, no snapshot`, async () => {
      const r = stoppedRig()
      r.setting.pools.push({ ...kept, account })
      r.machine('kept', account)
      r.machine('kept', account)
      r.busy.add('fp-kept-1').add('fp-kept-2')
      r.answers.set('vm-kept', 'off').set('vm-kept-2', 'gone')
      await r.pools.tick()
      const before = r.lists.count
      await r.minute()
      assert.equal(r.lists.count, before)
      await r.minute()
      // One listing for both; only the one it lacks is asked for itself.
      assert.equal(r.lists.count, before + 1)
      assert.deepEqual(r.asks, ['vm-kept-2'])
      assert.equal(r.pools.machines().length, 2)
      // Another pass within the minute asks nothing more.
      await r.pools.tick()
      assert.equal(r.lists.count, before + 1)
      await r.minute()
      assert.deepEqual(r.pools.machines(), [])
      assert.deepEqual(r.ended, [
        ['fp-kept-1', 'Its machine stopped'],
        ['fp-kept-2', 'Its machine stopped'],
      ])
      assert.deepEqual(r.destroyed, ['vm-kept', 'vm-kept-2'])
      assert.deepEqual(r.snapshots, [])
    })

  it('U23 leaves a machine alone that runs, whose provider does not answer, or that links again, and never asks for a linked one', async () => {
    const r = stoppedRig()
    r.setting.pools.push(kept)
    for (let i = 1; i <= 5; i++) {
      r.machine('kept')
      r.busy.add(`fp-kept-${i}`)
    }
    r.linked.add('fp-kept-1')
    r.answers
      .set('vm-kept', 'off')
      .set('vm-kept-2', 'active')
      .set('vm-kept-3', new Error('fetch failed'))
      .set('vm-kept-4', 'new')
      .set('vm-kept-5', 'off')
    await r.pools.tick()
    await r.minute(2)
    // It was off once, then links before the second read.
    r.linked.add('fp-kept-5')
    await r.minute(4)
    assert.equal(r.pools.machines().length, 5)
    assert.deepEqual(r.ended, [])
    assert.deepEqual(r.destroyed, [])
    assert.equal(r.asks.includes('vm-kept'), false)
    // A read that fails between two stopped ones starts the count again.
    r.linked.delete('fp-kept-5')
    await r.minute(3)
    r.answers.set('vm-kept-5', new Error('fetch failed'))
    await r.minute()
    r.answers.set('vm-kept-5', 'off')
    await r.minute()
    assert.equal(r.pools.machines().length, 5)
    await r.minute()
    assert.deepEqual(r.destroyed, ['vm-kept-5'])
  })

  it('U23 a machine its provider failed is as gone, one whose provider is away is not, and a listing that fails says nothing of any', async () => {
    const r = stoppedRig()
    r.setting.pools.push(kept)
    for (let i = 1; i <= 3; i++) {
      r.machine('kept')
      r.busy.add(`fp-kept-${i}`)
    }
    r.answers
      .set('vm-kept', new MachineFailed('NoMac session s1 failed', 'other'))
      .set('vm-kept-2', new ProviderError('no answer', 'unavailable'))
      .set('vm-kept-3', 'gone')
    await r.pools.tick()
    r.lists.fails = new ProviderError('no answer', 'unavailable')
    await r.minute(5)
    assert.deepEqual([r.asks, r.destroyed], [[], []])
    delete r.lists.fails
    await r.minute(2)
    assert.deepEqual(r.destroyed, ['vm-kept'])
    // The account did not answer for the second, so the third was not asked for.
    assert.equal(r.asks.includes('vm-kept-3'), false)
    assert.deepEqual(r.ended, [['fp-kept-1', 'Its machine stopped']])
  })

  it('U23 a stopped machine’s place is free by the time its stages end', async () => {
    const r = stoppedRig()
    r.setting.pools.push(kept)
    r.machine('kept')
    r.busy.add('fp-kept-1')
    r.answers.set('vm-kept', 'off')
    const full: string[][] = []
    const { options } = r.pools as unknown as {
      options: { workerGone: unknown }
    }
    options.workerGone = (): void => {
      full.push([...r.pools.room.full().keys()])
      r.busy.delete('fp-kept-1')
    }
    await r.pools.tick()
    assert.deepEqual([...r.pools.room.full().keys()], ['kept'])
    await r.minute(3)
    assert.deepEqual(full, [[]])
    assert.deepEqual(r.destroyed, ['vm-kept'])
  })

  it('U23 a running machine whose read is refused is left alone', async () => {
    const r = stoppedRig()
    r.setting.pools.push(kept)
    r.machine('kept')
    r.busy.add('fp-kept-1')
    r.answers.set(
      'vm-kept',
      new ProviderError('NoMac GET /mac/sessions/s1: 409', 'other'),
    )
    await r.pools.tick()
    await r.minute(5)
    assert(r.asks.includes('vm-kept'))
    assert.deepEqual([r.destroyed, r.ended], [[], []])
  })

  it('U23 drops a stopped machine a stage keeps busy on a VM host whose pool was removed', async () => {
    const r = stoppedRig()
    r.machine('kept', 'host:fp')
    r.busy.add('fp-kept-1')
    r.answers.set('vm-kept', 'off')
    await r.pools.tick()
    await r.minute(3)
    assert.deepEqual(r.destroyed, ['vm-kept'])
    assert.deepEqual(r.ended, [['fp-kept-1', 'Its machine stopped']])
  })

  it('U23 a machine that links while its provider is asked stays, and one whose destroy fails is still counted until the stray sweep', async () => {
    const r = stoppedRig()
    r.setting.pools.push(kept)
    r.machine('kept')
    r.busy.add('fp-kept-1')
    r.answers.set('vm-kept', 'off')
    await r.pools.tick()
    await r.minute(2)
    const has = r.answers.get.bind(r.answers)
    r.answers.get = (id): ReturnType<typeof has> => {
      r.linked.add('fp-kept-1')
      return has(id)
    }
    await r.minute()
    assert.deepEqual(r.ended, [])
    r.answers.get = has
    r.linked.clear()
    r.destroyFails.set('vm-kept', new Error('locked'))
    await r.minute(4)
    assert.deepEqual(r.ended, [['fp-kept-1', 'Its machine stopped']])
    assert.deepEqual(
      r.pools.machines().map((row) => row.state),
      ['retiring'],
    )
    r.destroyFails.clear()
    // The sweep asks for it again an hour after a destroy that failed.
    r.clock.now += 3_600_000
    await r.pools.tick()
    assert.deepEqual(r.pools.machines(), [])
  })

  it('retires a VM host’s chosen machine only if it is still idle when its lane reaches it', async () => {
    const r = rig()
    const first = r.machine('gone', 'host:fp')
    const second = r.machine('gone', 'host:fp')
    const destroys: string[] = []
    const host = {
      powerOff: async (): Promise<void> => await Promise.resolve(),
      destroy: async (id: string): Promise<void> => {
        destroys.push(id)
        // A stage takes the second machine while the first retires.
        r.busy.add('fp-gone-2')
        await Promise.resolve()
      },
    } as unknown as CloudProvider
    const providerOf = r.pools.providerOf.bind(r.pools)
    r.pools.providerOf = (account): CloudProvider | undefined =>
      account === 'host:fp' ? host : providerOf(account)
    await r.pools.tick()
    assert.deepEqual(destroys, ['vm-gone'])
    assert.deepEqual(
      r.pools.machines().map((row) => [row.id, row.state]),
      [[second, 'ready']],
    )
    assert.notEqual(first, second)
    // Once the stage is done, the next pass retires it.
    r.busy.delete('fp-gone-2')
    await r.pools.tick()
    assert.deepEqual(destroys, ['vm-gone', 'vm-gone-2'])
    assert.deepEqual(r.pools.machines(), [])
  })

  it('hands a reconciled VM host’s unrecorded VMs and snapshots to the stray sweep, and backs off a host that refuses its reconcile', async () => {
    const r = rig()
    r.setting.pools.push({ ...kept, account: 'host:fp' })
    let listing: Error | undefined = new ProviderError(
      'The VM host could not list its VMs',
      'unavailable',
      'host',
    )
    let lists = 0
    const destroys: string[] = []
    const deletes: string[] = []
    const host = {
      list: async () => {
        lists++
        if (listing != null) throw listing
        return await Promise.resolve([
          { id: 'mason-pool-abc-x', name: 'mason-pool-abc-x' },
        ])
      },
      snapshots: async () =>
        await Promise.resolve([
          { id: 'mason-pool-abc-s', name: 'mason-pool-abc-s' },
        ]),
      destroy: async (id: string) => {
        destroys.push(id)
        await Promise.resolve()
        throw new ProviderError(`${id} is locked`, 'unavailable', 'host')
      },
      deleteSnapshot: async (id: string) => {
        deletes.push(id)
        await Promise.resolve()
      },
    } as unknown as CloudProvider
    const providerOf = r.pools.providerOf.bind(r.pools)
    r.pools.providerOf = (account): CloudProvider | undefined =>
      account === 'host:fp' ? host : providerOf(account)
    await r.pools.reconcile()
    assert.equal(lists, 1)
    // The host's own refusal: asked again a minute later, then two.
    await r.pools.tick()
    assert.equal(lists, 2)
    await r.pools.tick()
    assert.equal(lists, 2)
    assert(
      r.logs.includes(
        'VM host fp was not reconciled: The VM host could not list its VMs; asking again in 1 minutes',
      ),
    )
    r.clock.now += 60_001
    await r.pools.tick()
    assert.equal(lists, 3)
    // Then it answers: its unrecorded VM and snapshot go to the sweep, and
    // a VM it will not delete yet is asked after a minute, not every pass.
    listing = undefined
    r.clock.now += 120_001
    await r.pools.tick()
    assert.equal(lists, 4)
    assert(
      r.logs.includes(
        'VM host fp was reconciled: 1 machines and 1 snapshots it has no record of go',
      ),
    )
    // The VM's refusal holds the host's other strays to the next pass.
    assert.deepEqual(destroys, ['mason-pool-abc-x'])
    assert.deepEqual(deletes, [])
    await r.pools.tick()
    assert.deepEqual(deletes, ['mason-pool-abc-s'])
    await r.pools.tick()
    assert.equal(lists, 4)
    assert.deepEqual(destroys, ['mason-pool-abc-x'])
    r.clock.now += 60_001
    await r.pools.tick()
    assert.deepEqual(destroys, ['mason-pool-abc-x', 'mason-pool-abc-x'])
  })
})

describe('Pool machine events', () => {
  it('U5.4 a pool tells its listeners each machine created, its first boot, paired, destroyed, retired, and each backoff', async () => {
    const fake = new FakeVmHost(root())
    fake.kind = 'proxmox'
    fake.firstBoot = 'first-boot 0\nok\n'
    const now = Date.UTC(2026, 11, 14)
    const master = new MasterDatabase(new DatabaseSync(':memory:'), () => now)
    const setting: CloudSetting = {
      monthlyBudget: 100,
      pools: [
        {
          name: 'pve',
          type: 'on-prem',
          account: 'host:pve-host',
          provider: 'proxmox',
          region: 'local',
          size: '2c-2g-20d',
          image: '9000',
          labels: [],
          maxNodes: 2,
          slots: 1,
          ttlMinutes: 10,
          maxHoursPerNode: 4,
        },
      ],
    }
    let paired = 0
    let atAssign: string[] = []
    const pairedCalls: string[] = []
    const pools = new Pools({
      paired: (fingerprint: string) => pairedCalls.push(fingerprint),
      master,
      registry: {
        get: (fingerprint: string) => ({ name: fingerprint }),
        link: (fingerprint: string) =>
          fingerprint === 'pve-host' ? {} : undefined,
        addMachine: async () => ({ fingerprint: `fp-vm-${++paired}` }),
        assign: async () => {
          atAssign = events.map((event) => event.text)
        },
        remove: () => undefined,
      },
      setting: () => setting,
      accountKey: () => undefined,
      vmHost: () => fake as unknown as RemoteVmHost,
      busy: () => false,
      masterId: 'abc',
    } as unknown as PoolsOptions)
    const events: PoolEvent[] = []
    pools.events.add((event) => events.push(event))
    const inner = pools as unknown as {
      installer: () => { repository: string; version: string }
      create: (
        pool: CloudSetting['pools'][number],
        installer: { repository: string; version: string },
      ) => Promise<void>
      pair: (row: unknown, provider: unknown) => Promise<void>
      discard: (row: unknown, provider: unknown, why: string) => Promise<void>
    }
    const installer = { repository: 'EdgeApp/mason', version: '2.8.0' }
    inner.installer = (): typeof installer => installer
    const provider = pools.providerOf('host:pve-host')
    const texts = (machine: number): string[] =>
      events
        .filter((event) => event.machine === machine)
        .map((event) => `${event.pool} ${event.text}`)
    const settle = async (machine: number, text: RegExp): Promise<void> => {
      for (let i = 0; i < 200; i++) {
        if (texts(machine).some((line) => text.test(line))) return
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      assert.fail(`${text} never came: ${texts(machine).join('\n')}`)
    }
    const row = (id: number): Json =>
      pools.machines('pve').find((entry) => entry.id === id)

    // Made, its first boot, then paired.
    await inner.create(setting.pools[0]!, installer)
    await settle(1, /first boot finished/)
    await settle(1, /created/)
    const name = row(1).provider_id as string
    await inner.pair(row(1), provider)
    // Created first, then its first boot, whichever the provider said first.
    assert.deepEqual(texts(1), [
      `pve created ${name} from 9000`,
      'pve first boot started',
      'pve first boot finished',
      `pve paired as ${name} in 0 s`,
    ])
    // Paired before assign gives the node its type, so the waiting stage,
    // placed on it at once, still hears it.
    assert(atAssign.includes(`paired as ${name} in 0 s`), atAssign.join('\n'))
    // A build pool machine's pairing is no browser pool's: nothing is called.
    assert.deepEqual(pairedCalls, [])
    // Retired: retiring, then destroyed.
    await pools.retire(row(1), 'It was idle for 10 minutes')
    assert.deepEqual(texts(1).slice(4), [
      'pve retiring: It was idle for 10 minutes',
      'pve destroyed: It was idle for 10 minutes',
    ])
    // A first boot that fails: its error, then discarded, and the pool waits ten minutes.
    fake.firstBoot = 'first-boot 1\ncurl: connect EHOSTUNREACH\n'
    await inner.create(setting.pools[0]!, installer)
    await settle(2, /first boot failed/)
    await settle(2, /created/)
    const row2 = row(2).provider_id as string
    await inner.pair(row(2), provider)
    // The first boot's events and the create's race each other.
    assert.deepEqual(texts(2).sort(), [
      'pve backing off 10 min: The last pve machine failed its setup, so the next starts in 10 minutes: Its first-boot script exited 1: curl: connect EHOSTUNREACH',
      `pve created ${row2} from 9000`,
      'pve destroyed: Its first-boot script exited 1: curl: connect EHOSTUNREACH',
      'pve first boot failed: Its first-boot script exited 1: curl: connect EHOSTUNREACH',
      'pve first boot started',
    ])
    assert.match(texts(2).at(-1)!, /^pve backing off 10 min/)
    // No room on the host: backing off five minutes.
    fake.cores = 1
    await inner.create(setting.pools[0]!, installer)
    assert.match(
      texts(3).at(-1)!,
      /^pve backing off 5 min: The cloud provider refused a new pve machine \(capacity\): .* needs 2 vCPUs; 1 are free$/,
    )
    // A machine that never paired is destroyed with why.
    fake.cores = 10
    fake.firstBoot = 'running\n'
    await inner.create(setting.pools[0]!, installer)
    await inner.discard(row(4), provider, 'It did not pair in time')
    assert.equal(texts(4).at(-1), 'pve destroyed: It did not pair in time')
    // A destroy that fails says so.
    fake.firstBoot = 'first-boot 0\nok\n'
    await inner.create(setting.pools[0]!, installer)
    fake.failing.destroy = new Error('The host is busy')
    await inner.discard(row(5), provider, 'It did not pair in time')
    assert.equal(
      texts(5).at(-1),
      'pve not destroyed (It did not pair in time): The host is busy',
    )
  })
})

describe('Pools matched to an entry by selector', () => {
  const onPrem = (): UnitPools =>
    unitPools([
      {
        name: 'tart-mac',
        type: 'on-prem',
        provider: 'tart',
        image: 'macos-tahoe-base',
      },
      {
        name: 'proxmox-a',
        type: 'on-prem',
        provider: 'proxmox',
        image: '9000',
      },
      {
        name: 'proxmox-b',
        type: 'on-prem',
        provider: 'proxmox',
        image: '9000',
      },
    ])

  it('U2.3 a pool whose release GitHub has not answered for yet serves: the stage waits on it; a refused release does not', () => {
    const u = onPrem()
    u.release({
      reason: 'Checking release v2.8.0 on GitHub for proxmox-a machines',
      pending: true,
    })
    assert.deepEqual(
      u.pools.demand({ type: 'on-prem', os: 'linux', arch: 'x64' }),
      {
        pool: 'proxmox-a',
        reason: 'Checking release v2.8.0 on GitHub for proxmox-a machines',
        serving: true,
        skipped: [],
      },
    )
    u.release({
      reason:
        'Cannot read release v2.8.0 of EdgeApp/mason on GitHub for proxmox-a machines: GitHub answered 404',
      pending: false,
    })
    const refused = u.pools.demand({
      type: 'on-prem',
      os: 'linux',
      arch: 'x64',
    })
    assert.equal(refused?.serving, false)
    assert.deepEqual(u.created, [])
    u.release()
    assert.equal(
      u.pools.demand({ type: 'on-prem', os: 'linux', arch: 'x64' })?.pool,
      'proxmox-a',
    )
    assert.deepEqual(u.created, ['proxmox-a'])
  })

  it('U3.2 starts the first pool of the type whose machines have the entry’s system and architecture', () => {
    const u = onPrem()
    u.arch.set('proxmox-a-host', 'x64')
    u.arch.set('proxmox-b-host', 'x64')
    assert.deepEqual(
      u.pools.poolsFor({ type: 'on-prem' }).map((pool) => pool.name),
      ['tart-mac', 'proxmox-a', 'proxmox-b'],
    )
    assert.deepEqual(
      u.pools.demand({ type: 'on-prem', os: 'linux', arch: 'x64' }),
      {
        pool: 'proxmox-a',
        reason: 'Starting a proxmox-a machine',
        serving: true,
        skipped: [],
        starting: 'proxmox on proxmox-a-host, 9000, s-1vcpu-1gb',
      },
    )
    assert.deepEqual(u.created, ['proxmox-a'])
    assert.deepEqual(u.pools.demand({ type: 'on-prem', os: 'macos' }), {
      pool: 'tart-mac',
      reason: 'Starting a tart-mac machine',
      serving: true,
      skipped: [],
      starting: 'tart on tart-mac-host, macos-tahoe-base, s-1vcpu-1gb',
    })
    assert.deepEqual(u.created, ['proxmox-a', 'tart-mac'])
    // Only the Proxmox pools' hosts are read, once a minute each, however
    // many entries ask.
    for (let i = 0; i < 10; i++)
      u.pools.poolsFor({ type: 'on-prem', os: 'linux', arch: 'x64' })
    assert.deepEqual(u.archReads, ['proxmox-a-host', 'proxmox-b-host'])
    // A Proxmox node that reports ARM64 makes ARM64 machines.
    const v = onPrem()
    v.arch.set('proxmox-b-host', 'arm64')
    assert.deepEqual(
      v.pools
        .poolsFor({ type: 'on-prem', arch: 'arm64' })
        .map((pool) => pool.name),
      ['tart-mac', 'proxmox-b'],
    )
    // A host not yet reported is read again on the next lookup: once it
    // reports ARM64, an ARM64 entry takes its pool at once.
    const w = onPrem()
    assert.deepEqual(
      w.pools
        .poolsFor({ type: 'on-prem', arch: 'arm64' })
        .map((pool) => pool.name),
      ['tart-mac'],
    )
    w.arch.set('proxmox-b-host', 'arm64')
    assert.deepEqual(
      w.pools
        .poolsFor({ type: 'on-prem', arch: 'arm64' })
        .map((pool) => pool.name),
      ['tart-mac', 'proxmox-b'],
    )
    assert.deepEqual(
      w.pools
        .poolsFor({ type: 'on-prem', arch: 'x64' })
        .map((pool) => pool.name),
      ['proxmox-a'],
    )
    // A string names a type; master, another type or no type match none.
    assert.equal(u.pools.poolsFor('on-prem').length, 3)
    assert.deepEqual(u.pools.poolsFor('master'), [])
    assert.deepEqual(u.pools.poolsFor('cloud'), [])
    assert.deepEqual(u.pools.poolsFor({ os: 'linux' }), [])
  })

  it('U3.3 passes a pool backing off to the next of its type, naming it in skipped', () => {
    const u = onPrem()
    u.backOff('proxmox-a', 'The cloud provider refused a new proxmox-a machine')
    assert.deepEqual(u.pools.demand({ type: 'on-prem', os: 'linux' }), {
      pool: 'proxmox-b',
      reason: 'Starting a proxmox-b machine',
      serving: true,
      skipped: [
        {
          pool: 'proxmox-a',
          reason: 'The cloud provider refused a new proxmox-a machine',
        },
      ],
      starting: 'proxmox on proxmox-b-host, 9000, s-1vcpu-1gb',
    })
    assert.deepEqual(u.created, ['proxmox-b'])
    // With none able, the last pool answers and the others are skipped.
    u.backOff('proxmox-b', 'Backing off b')
    assert.deepEqual(u.pools.demand({ type: 'on-prem', os: 'linux' }), {
      pool: 'proxmox-b',
      reason: 'Backing off b',
      serving: false,
      skipped: [
        {
          pool: 'proxmox-a',
          reason: 'The cloud provider refused a new proxmox-a machine',
        },
      ],
    })
    assert.deepEqual(u.created, ['proxmox-b'])
  })

  it('U3.3 a pool whose machine is starting serves before an earlier pool that can serve again starts another', () => {
    const u = onPrem()
    const entry = { type: 'on-prem', os: 'linux' as const }
    u.backOff('proxmox-a', 'The cloud provider refused a new proxmox-a machine')
    assert.equal(u.pools.demand(entry)?.pool, 'proxmox-b')
    assert.deepEqual(u.created, ['proxmox-b'])
    // proxmox-b's machine is still being made when proxmox-a's backoff ends.
    u.master.db
      .prepare(
        "INSERT INTO cloud_machines(pool,state,size,created_at) VALUES('proxmox-b','creating','s-1vcpu-1gb',0)",
      )
      .run()
    ;(u.pools as unknown as { backoff: Map<string, unknown> }).backoff.delete(
      'proxmox-a',
    )
    assert.deepEqual(u.pools.demand(entry), {
      pool: 'proxmox-b',
      reason: 'Waiting for a proxmox-b machine to start',
      serving: true,
      skipped: [],
    })
    assert.deepEqual(u.created, ['proxmox-b'])
    // An earlier pool that cannot serve is still named.
    u.backOff('proxmox-a', 'Backing off a')
    assert.deepEqual(u.pools.demand(entry)?.skipped, [
      { pool: 'proxmox-a', reason: 'Backing off a' },
    ])
    assert.deepEqual(u.created, ['proxmox-b'])
  })

  it('U3.4 an entry whose labels no pool has matches no pool', () => {
    const u = unitPools([
      {
        name: 'pve',
        type: 'on-prem',
        provider: 'proxmox',
        labels: ['setup', 'big'],
      },
    ])
    assert.equal(
      u.pools.demand({ type: 'on-prem', labels: ['signer'] }),
      undefined,
    )
    assert.equal(
      u.pools.demand({ type: 'on-prem', labels: ['big', 'signer'] }),
      undefined,
    )
    assert.equal(
      u.pools.demand({ type: 'on-prem', labels: ['big'] })?.pool,
      'pve',
    )
    assert.deepEqual(u.created, ['pve'])
  })

  it('U10 test machines take places of a pool’s maximum: a stage overflows past them, or waits at the limit', () => {
    const pool = (name: string, maxNodes: number): UnitPool => ({
      name,
      type: 'on-prem',
      provider: 'proxmox',
      labels: ['builder', 'tester'],
      maxNodes,
    })
    const u = unitPools([pool('first', 3), pool('second', 1)])
    let next = 0
    const test = (name: string | null, state = 'ready'): void => {
      u.master.db
        .prepare(
          `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,pool,created_at,expires_at)
           VALUES(?,'key:k1','p','[]','{}','ubuntu','24.04','x64','proxmox','r','s',1,1,1,0,'{}','inbound','k','k',?,?,1,2)`,
        )
        .run(`tm-${String(next++).padStart(10, '0')}`, state, name)
    }
    test('first')
    test('first', 'destroying')
    // Neither takes a place: a destroyed one, and one made before pools were.
    test('first', 'destroyed')
    test(null)
    const ask = (): string | undefined =>
      u.pools.demand({ type: 'on-prem' })?.pool
    assert.equal(ask(), 'first')
    u.machine('first')
    assert.equal(ask(), 'second')
    assert.deepEqual(u.created, ['first', 'second'])
    u.machine('second')
    assert.match(
      u.pools.demand({ type: 'on-prem' })!.reason,
      /The \w+ pool is at its \d-machine limit/,
    )
    assert.deepEqual(
      u.pools
        .listing()
        .map((entry) => [
          entry.name,
          entry.testMachines,
          entry.machines.length,
        ]),
      [
        ['first', 2, 1],
        ['second', 0, 1],
      ],
    )
  })

  it('U10 a waiting stage counts every pool with one query a table, however many pools it matches', () => {
    const asked = (count: number): number => {
      const u = unitPools(
        Array.from({ length: count }, (_, index) => ({
          name: `pool-${index}`,
          type: 'on-prem',
          provider: 'proxmox' as const,
        })),
      )
      for (let index = 0; index < count; index++) u.machine(`pool-${index}`)
      const prepare = u.master.db.prepare.bind(u.master.db)
      let queries = 0
      u.master.db.prepare = (sql: string): ReturnType<typeof prepare> => {
        if (/FROM (cloud|test)_machines/.test(sql)) queries++
        return prepare(sql)
      }
      for (let stage = 0; stage < 10; stage++)
        assert.match(
          u.pools.demand({ type: 'on-prem' })!.reason,
          /at its 1-machine limit/,
        )
      return queries / 10
    }
    assert.equal(asked(8), asked(1))
    assert(asked(8) <= 3, String(asked(8)))
  })

  it('U3.5 makesMacs answers over the pools an entry matches', () => {
    const u = onPrem()
    assert.equal(u.pools.makesMacs('on-prem'), true)
    assert.equal(u.pools.makesMacs({ type: 'on-prem', os: 'linux' }), false)
    assert.equal(u.pools.makesMacs({ type: 'on-prem', os: 'macos' }), true)
    assert.equal(u.pools.makesMacs({ type: 'on-prem', arch: 'x64' }), false)
    assert.equal(u.pools.makesMacs('cloud'), undefined)
    assert.deepEqual(u.created, [])
  })

  it('U2 a pool labelled tester and not builder matches no entry; one with both does; its setup label still answers a setup', () => {
    const pool = (name: string, labels: string[]): UnitPool => ({
      name,
      type: 'on-prem',
      provider: 'proxmox',
      labels,
    })
    const u = unitPools([
      pool('tests', ['tester']),
      pool('tests-setup', ['tester', 'setup']),
      pool('both', ['builder', 'tester']),
      pool('builds', ['builder']),
      pool('plain', []),
    ])
    const names = (entry: NodeSelector): string[] =>
      u.pools.poolsFor(entry).map((match) => match.name)
    assert.deepEqual(names('on-prem'), ['both', 'builds', 'plain'])
    assert.deepEqual(names({ type: 'on-prem', labels: ['tester'] }), ['both'])
    assert.deepEqual(names({ type: 'on-prem', labels: ['builder'] }), [
      'both',
      'builds',
    ])
    assert.equal(u.pools.setupDemand(), 'Starting a tests-setup machine')
    // A machine of theirs runs no builds either, though it runs a setup.
    const machine = u.master.db.prepare(
      "INSERT INTO cloud_machines(pool,size,state,created_at,fingerprint) VALUES(?,'s','ready',1,?)",
    )
    for (const name of ['tests-setup', 'both', 'plain', 'removed'])
      machine.run(name, `fp-${name}`)
    assert.deepEqual(
      ['tests-setup', 'both', 'plain', 'removed', 'none'].filter((name) =>
        u.pools.testsOnly(`fp-${name}`),
      ),
      ['tests-setup'],
    )
    const only = unitPools([pool('tests', ['tester'])])
    assert.equal(only.pools.demand({ type: 'on-prem' }), undefined)
    assert.deepEqual(only.created, [])
  })

  const SIZES = {
    small: { priceHourly: 0.018, cores: 1, memoryGb: 2, diskGb: 50 },
    middle: { priceHourly: 0.0714, cores: 4, memoryGb: 8, diskGb: 160 },
    large: { priceHourly: 0.2857, cores: 16, memoryGb: 32, diskGb: 640 },
  }
  const droplets = (
    name: string,
    size: string,
    extra: Partial<UnitPool> = {},
  ): UnitPool => ({
    name,
    type: 'cloud',
    provider: 'digitalocean',
    size,
    ...extra,
  })
  const named = (u: UnitPools): string[] =>
    u.pools.poolsFor('cloud').map((pool) => pool.name)

  it('U4 a stage starts the lowest-priced matching pool, and a full one overflows to the next price', async () => {
    const u = unitPools([
      droplets('large', 'large'),
      droplets('middle', 'middle'),
      droplets('small', 'small'),
    ])
    u.sizes.set('do', SIZES)
    // Before the prices are read, the order they are listed in.
    assert.deepEqual(named(u), ['large', 'middle', 'small'])
    await u.readPrices()
    assert.deepEqual(named(u), ['small', 'middle', 'large'])
    assert.deepEqual(
      u.setting.pools.map((pool) => u.pools.priceOf(pool)),
      [0.2857, 0.0714, 0.018],
    )
    const lines = [
      '$ GET /api/v2/cloud/pools',
      ...u.pools
        .listing()
        .map(
          (pool) =>
            `  ${pool.name}: $${pool.priceHourly} an hour, at most ${pool.maxNodes}`,
        ),
    ]
    for (const expected of ['small', 'middle', 'large']) {
      const answer = u.pools.demand('cloud')!
      lines.push(
        `$ a stage asks for a cloud node (${u.pools.machines().length} running)`,
        `  ${answer.reason}`,
      )
      assert.equal(answer.pool, expected)
      assert.equal(answer.reason, `Starting a ${expected} machine`)
      u.machine(expected)
    }
    const full = u.pools.demand('cloud')!
    lines.push(
      '$ a stage asks for a cloud node (3 running)',
      `  ${full.reason}`,
    )
    assert.equal(full.reason, 'The small pool is at its 1-machine limit')
    assert.deepEqual(u.created, ['small', 'middle', 'large'])
    if (process.env.MASON_PROOF_DIR != null)
      writeFileSync(
        path.join(process.env.MASON_PROOF_DIR, 'build-lowest-price.log'),
        `${lines.join('\n')}\n`,
      )
  })

  it('U4 a free pool comes before a paid one, larger or not; free ones go to the smaller; equal ones as listed', async () => {
    const free = (name: string, cpus: number, memoryGb: number): UnitPool => ({
      name,
      type: 'cloud',
      provider: 'proxmox',
      cpus,
      memoryGb,
      diskGb: 100,
    })
    const u = unitPools([
      droplets('small', 'small'),
      free('big', 4, 18),
      free('twin-a', 2, 4),
      free('twin-b', 2, 4),
      free('more-memory', 2, 8),
    ])
    u.sizes.set('do', SIZES)
    await u.readPrices()
    assert.deepEqual(named(u), [
      'twin-a',
      'twin-b',
      'more-memory',
      'big',
      'small',
    ])
    assert.equal(u.pools.priceOf(u.setting.pools[1]!), 0)
  })

  it('U4 a dearer pool already starting a machine for the stage keeps it from starting a second', async () => {
    const u = unitPools([
      droplets('large', 'large'),
      droplets('small', 'small'),
    ])
    u.sizes.set('do', SIZES)
    await u.readPrices()
    u.starting('large', 'job/build')
    const answer = u.pools.demand('cloud', undefined, 'job/build')
    assert.equal(answer?.pool, 'large')
    assert.deepEqual(u.created, [])
  })

  it('U5 an account’s prices are one read an hour; a failed read keeps the last; a pool with none comes last', async () => {
    const u = unitPools([
      droplets('unknown', 'small', { account: 'other' }),
      droplets('unsold', 'gone'),
      droplets('large', 'large'),
      droplets('small', 'small'),
    ])
    u.sizes.set('do', SIZES).set('other', new Error('The provider is away'))
    await u.readPrices()
    await u.readPrices()
    assert.deepEqual(u.priceReads.sort(), ['do', 'other'])
    assert.deepEqual(named(u), ['small', 'large', 'unknown', 'unsold'])
    assert.equal('priceHourly' in u.pools.listing()[0]!, false)
    // The failed one is asked again after five minutes, the other in an hour.
    u.clock.now += 5 * 60_000
    u.sizes.set('other', { small: { priceHourly: 0.01 } })
    await u.readPrices()
    assert.deepEqual(u.priceReads, ['do', 'other', 'other'])
    assert.deepEqual(named(u), ['unknown', 'small', 'large', 'unsold'])
    u.clock.now += 55 * 60_000
    u.sizes.set('do', new Error('The provider is away'))
    await u.readPrices()
    assert.deepEqual(u.priceReads, ['do', 'other', 'other', 'do'])
    assert.equal(u.pools.priceOf(u.setting.pools[3]!), 0.018)
    // An account no pool uses is read no more, and forgotten.
    u.setting.pools = u.setting.pools.slice(0, 1)
    u.clock.now += 3_600_000
    await u.readPrices()
    assert.deepEqual(u.priceReads.slice(4), ['other'])
  })

  it('U5 a NoMac pool is priced by its offer and follows a Mac’s own', async () => {
    const u = unitPools([
      {
        name: 'rented',
        type: 'cloud',
        provider: 'nomac',
        size: 'standard',
        account: 'nomac',
      },
      {
        name: 'own',
        type: 'cloud',
        provider: 'tart',
        image: 'macos-tahoe-base',
      },
    ])
    u.sizes.set('nomac', { standard: { priceHourly: 0.8 } })
    await u.readPrices()
    assert.deepEqual(named(u), ['own', 'rented'])
    assert.equal(u.pools.priceOf(u.setting.pools[0]!), 0.8)
  })

  describe('a NoMac account’s most Macs at once', () => {
    const mac = (name: string, maxNodes: number): UnitPool => ({
      name,
      type: name,
      provider: 'nomac',
      account: 'do',
      maxNodes,
    })
    const waits = (pool: string, macs: string): string =>
      `The ${pool} pool waits: NoMac runs at most ${macs} at once for its account`

    it('U3 a third Mac starts when the account’s limit allows it, and not when it does not; its pools share the limit', () => {
      const u = unitPools([mac('a', 10), mac('b', 10)])
      u.mostMacs.set('do', 2)
      u.machine('a')
      u.machine('b')
      for (const pool of ['a', 'b']) {
        const answer = u.pools.demand(pool)
        assert.equal(answer?.reason, waits(pool, '2 Macs'))
        assert.equal(answer?.serving, true)
      }
      assert.deepEqual(u.created, [])
      u.mostMacs.set('do', 3)
      assert.equal(u.pools.demand('a')?.reason, 'Starting a a machine')
      assert.deepEqual(u.created, ['a'])
      // A limit that fell below what runs starts nothing.
      u.mostMacs.set('do', 1)
      assert.equal(u.pools.demand('b')?.reason, waits('b', '1 Mac'))
      // A Mac being stopped still counts, a stopped one does not.
      u.mostMacs.set('do', 2)
      u.master.db
        .prepare("UPDATE cloud_machines SET state='retiring' WHERE pool='a'")
        .run()
      assert.equal(u.pools.demand('b')?.reason, waits('b', '2 Macs'))
      u.master.db
        .prepare("UPDATE cloud_machines SET state='destroyed' WHERE pool='a'")
        .run()
      assert.equal(u.pools.demand('b')?.reason, 'Starting a b machine')
    })

    it('U3 a limit NoMac has not said holds nothing back, another account’s Macs do not count, and a stage goes on to a pool with room', () => {
      const u = unitPools([
        mac('a', 10),
        { ...mac('other', 10), account: 'two' },
        { name: 'vm', type: 'a', provider: 'tart', maxNodes: 1 },
      ])
      u.sizes.set('two', {})
      for (let i = 0; i < 4; i++) u.machine('a')
      for (let i = 0; i < 4; i++) u.machine('other')
      // The cheaper VM pool is full, so the Mac’s is asked.
      u.machine('vm')
      assert.equal(u.pools.demand('a')?.reason, 'Starting a a machine')
      u.mostMacs.set('do', 5)
      assert.equal(u.pools.demand('a')?.reason, 'Starting a a machine')
      u.mostMacs.set('do', 4)
      u.setting.pools[2]!.maxNodes = 2
      const answer = u.pools.demand('a')
      assert.equal(answer?.pool, 'vm')
      assert.deepEqual(u.created, ['a', 'a', 'vm'])
    })

    it('U3 a stage whose pool has no Mac of its own at the account’s limit goes on to its next entry; one whose pool has waits', () => {
      const u = unitPools([
        mac('a', 10),
        mac('b', 10),
        { name: 'vm', type: 'vm', provider: 'digitalocean', maxNodes: 1 },
      ])
      const walk = (types: string[]): unknown =>
        walkOn(
          { name: 'build', on: types } as unknown as Parameters<
            typeof walkOn
          >[0],
          {
            free: () => undefined,
            demand: (selector, start) => u.pools.demand(selector, start),
          },
        )
      u.mostMacs.set('do', 1)
      u.machine('a')
      assert.deepEqual(walk(['b']), { reason: waits('b', '1 Mac') })
      assert.deepEqual(walk(['a', 'vm']), { reason: waits('a', '1 Mac') })
      // Its Mac being wiped leaves it the place within minutes.
      const { id } = u.pools.machines()[0]!
      u.master.db
        .prepare("UPDATE cloud_machines SET state='retiring' WHERE id=?")
        .run(id)
      const { retiring } = u.pools as unknown as { retiring: Set<number> }
      retiring.add(id)
      assert.deepEqual(walk(['a', 'vm']), { reason: waits('a', '1 Mac') })
      assert.deepEqual(u.created, [])
      assert.deepEqual(walk(['b', 'vm']), { reason: 'Starting a vm machine' })
      assert.deepEqual(u.created, ['vm'])
    })

    it('U3 a pool moved to an account at its limit waits for the Mac it still has on the one before', () => {
      const u = unitPools([mac('a', 10), { ...mac('b', 10), account: 'two' }])
      u.sizes.set('two', {})
      u.machine('a')
      u.machine('b')
      u.master.db
        .prepare("UPDATE cloud_machines SET account='do' WHERE pool='a'")
        .run()
      u.mostMacs.set('two', 1)
      u.setting.pools[0]!.account = 'two'
      const answer = u.pools.demand('a')
      assert.equal(answer?.reason, waits('a', '1 Mac'))
      assert.equal(answer?.serving, true)
      assert.deepEqual(u.created, [])
    })

    it('U3 one ask counts the Macs once, by the state index', () => {
      const u = unitPools([
        { ...mac('a', 10), type: 'mac' },
        { ...mac('b', 10), type: 'mac' },
        { ...mac('c', 10), type: 'mac' },
      ])
      u.mostMacs.set('do', 1)
      u.machine('a')
      const prepare = u.master.db.prepare.bind(u.master.db)
      const asked: string[] = []
      u.master.db.prepare = (sql: string): ReturnType<typeof prepare> => {
        asked.push(sql)
        return prepare(sql)
      }
      assert.equal(u.pools.demand('mac')?.reason, waits('a', '1 Mac'))
      const counts = asked.filter((sql) =>
        sql.startsWith('SELECT * FROM cloud_machines'),
      )
      assert.equal(counts.length, 1)
      assert.match(
        JSON.stringify(prepare(`EXPLAIN QUERY PLAN ${counts[0]!}`).all()),
        /cloud_machines_state/,
      )
    })

    it('U4 a browser demand starts no more Macs than the account has left, over its pools, and at most five at a time', () => {
      const browsers = { generic: 1, gpu: 0, videoDecode: 0, hevc: 0 }
      const demand = { generic: { waiting: 10, paidWaiting: 10 } }
      const pools = (): UnitPools =>
        unitPools([
          { ...mac('a', 2), browsers },
          { ...mac('b', 10), browsers },
        ])
      const u = pools()
      u.mostMacs.set('do', 3)
      assert.deepEqual(
        u.pools.browserDemand(demand, () => true),
        {
          generic: {
            pool: 'a',
            reason: 'The a pool is at its 2-machine limit',
          },
        },
      )
      assert.deepEqual(u.created, ['a', 'a', 'b'])
      // The account, not the pool, is what holds these back.
      const full = pools()
      full.mostMacs.set('do', 1)
      full.machine('b')
      assert.deepEqual(
        full.pools.browserDemand(demand, () => true),
        { generic: { pool: 'a', reason: waits('a', '1 Mac') } },
      )
      assert.deepEqual(full.created, [])
      // NoMac refuses a sixth start while five wait; said no limit or a high one.
      for (const most of [undefined, 10]) {
        const many = unitPools([{ ...mac('b', 10), browsers }])
        if (most != null) many.mostMacs.set('do', most)
        assert.deepEqual(
          many.pools.browserDemand(demand, () => true),
          {
            generic: {
              pool: 'b',
              reason: 'The b pool waits: 5 Macs of its account are starting',
            },
          },
        )
        assert.equal(many.created.length, 5)
      }
    })

    it('U4 a stage’s pool starts no Mac while five of its account are starting, and goes on to one with room', () => {
      const u = unitPools([
        mac('a', 10),
        mac('b', 10),
        { name: 'vm', type: 'a', provider: 'digitalocean', maxNodes: 1 },
      ])
      u.mostMacs.set('do', 10)
      for (let i = 0; i < 5; i++) u.starting('b')
      u.machine('vm')
      assert.deepEqual(u.pools.demand('a')?.skipped, [
        {
          pool: 'a',
          reason: 'The a pool waits: 5 Macs of its account are starting',
        },
      ])
      assert.deepEqual(u.created, [])
      u.setting.pools[2]!.maxNodes = 2
      assert.equal(u.pools.demand('a')?.pool, 'vm')
      u.master.db
        .prepare("UPDATE cloud_machines SET state='ready' WHERE id=1")
        .run()
      u.setting.pools[2]!.maxNodes = 1
      assert.equal(u.pools.demand('a')?.reason, 'Starting a a machine')
      assert.deepEqual(u.created, ['vm', 'a'])
    })

    it('U5 a start that NoMac refuses for the limit has the limit read again, and no other refusal does', () => {
      const u = unitPools([mac('a', 10)])
      const refused = (
        u.pools as unknown as {
          refused: (pool: unknown, error: unknown) => void
        }
      ).refused.bind(u.pools)
      refused(
        u.setting.pools[0],
        new ProviderError('no', 'capacity', 'queue_full'),
      )
      assert.deepEqual(u.limitsReached, [])
      refused(
        u.setting.pools[0],
        new ProviderError('no', 'capacity', 'session_limit_reached'),
      )
      assert.deepEqual(u.limitsReached, ['do'])
      assert.match(u.pools.demand('a')!.reason, /refused a new a machine/)
    })
  })

  it('U1 a pool of 200 whose host is full waits out its refusal, and the stage takes the next pool', () => {
    const u = unitPools([
      { name: 'host', type: 'cloud', provider: 'proxmox', maxNodes: 200 },
      { name: 'paid', type: 'cloud', provider: 'digitalocean' },
    ])
    u.machine('host')
    u.backOff('host', 'The host needs 2 vCPUs; 1 are free')
    const answer = u.pools.demand('cloud')
    assert.equal(answer?.pool, 'paid')
    assert.deepEqual(answer?.skipped, [
      { pool: 'host', reason: 'The host needs 2 vCPUs; 1 are free' },
    ])
    assert.deepEqual(u.created, ['paid'])
  })

  it('U3.6 setupDemand asks the non-Mac pool labelled setup, not the first of its type', () => {
    const u = unitPools([
      { name: 'mac', type: 'build', provider: 'nomac', labels: ['setup'] },
      { name: 'pve-plain', type: 'linux', provider: 'proxmox' },
      {
        name: 'pve-setup',
        type: 'linux',
        provider: 'proxmox',
        labels: ['setup'],
      },
    ])
    assert.equal(u.pools.setupDemand(), 'Starting a pve-setup machine')
    assert.deepEqual(u.created, ['pve-setup'])
    // With only a Mac labelled setup, the Mac's pool is asked.
    const mac = unitPools([
      { name: 'mac', type: 'build', provider: 'nomac', labels: ['setup'] },
    ])
    assert.equal(mac.pools.setupDemand(), 'Starting a mac machine')
    assert.equal(unitPools([]).pools.setupDemand(), undefined)
  })

  it('U3.6 a setup pool with no room passes a setup on to the next: the cheapest first, a Mac last', () => {
    const labels = ['setup']
    const u = unitPools([
      { name: 'mac', type: 'build', provider: 'nomac', labels },
      { name: 'paid', type: 'cloud', provider: 'digitalocean', labels },
      { name: 'host', type: 'linux', provider: 'proxmox', labels },
    ])
    u.backOff('host', 'The host is full')
    const answer = u.pools.setupAnswer()
    assert.equal(answer?.pool, 'paid')
    assert.deepEqual(answer?.skipped, [
      { pool: 'host', reason: 'The host is full' },
    ])
    assert.deepEqual(u.created, ['paid'])
    const mac = unitPools(u.setting.pools)
    mac.backOff('host', 'The host is full')
    mac.backOff('paid', 'The account is at its limit')
    assert.equal(mac.pools.setupAnswer()?.pool, 'mac')
  })

  it('U3.7 each pool keeps its own budget, account, host, reconcile and limit reasons', () => {
    const two = (
      first: UnitPool,
      extra: { monthlyBudget?: number } = {},
    ): UnitPools =>
      unitPools(
        [first, { name: 'pve-b', type: 'on-prem', provider: 'proxmox' }],
        extra,
      )
    const skippedFor = (u: UnitPools): PoolAnswer => {
      const answer = u.pools.demand('on-prem')!
      assert.equal(answer.pool, 'pve-b')
      assert.deepEqual(u.created, ['pve-b'])
      return answer
    }
    // A spent budget holds a cloud pool back, never a VM host's, which is
    // free and so asked first.
    const paid = (
      reason: string,
      account = 'do',
      monthlyBudget = 100,
    ): void => {
      const pool: UnitPool = {
        name: 'do-a',
        type: 'on-prem',
        provider: 'digitalocean',
        account,
      }
      assert.deepEqual(skippedFor(two(pool, { monthlyBudget })).skipped, [])
      const alone = unitPools([pool], { monthlyBudget })
      assert.deepEqual(alone.pools.demand('on-prem'), {
        pool: 'do-a',
        reason,
        serving: false,
        skipped: [],
      })
      assert.deepEqual(alone.created, [])
    }
    paid(
      'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
      'do',
      0,
    )
    paid(
      "The do-a pool's cloud account gone is gone: add it on the Cloud page",
      'gone',
    )
    const offline = two({ name: 'pve-a', type: 'on-prem', provider: 'proxmox' })
    offline.offline.add('pve-a-host')
    assert.deepEqual(skippedFor(offline).skipped, [
      {
        pool: 'pve-a',
        reason: "The pve-a pool's VM host pve-a-host is offline",
      },
    ])
    // A reconciling pool serves the stage: it waits on it.
    const reconcile = two({
      name: 'pve-a',
      type: 'on-prem',
      provider: 'proxmox',
    })
    reconcile.unreconcile('host:pve-a-host')
    assert.deepEqual(reconcile.pools.demand('on-prem'), {
      pool: 'pve-a',
      reason: "Waiting to reconcile the pve-a pool's VM host pve-a-host",
      serving: true,
      skipped: [],
    })
    assert.deepEqual(reconcile.created, [])
  })

  it('U3.7 a full pool passes the stage to a later pool of its entry with room, and serves when none has', () => {
    const u = unitPools([
      { name: 'pve-a', type: 'on-prem', provider: 'proxmox' },
      { name: 'pve-b', type: 'on-prem', provider: 'proxmox' },
    ])
    u.machine('pve-a')
    assert.deepEqual(u.pools.demand('on-prem'), {
      pool: 'pve-b',
      reason: 'Starting a pve-b machine',
      serving: true,
      skipped: [
        { pool: 'pve-a', reason: 'The pve-a pool is at its 1-machine limit' },
      ],
      starting: 'proxmox on pve-b-host, ubuntu-24-04-x64, s-1vcpu-1gb',
    })
    assert.deepEqual(u.created, ['pve-b'])
    // Both full: the stage waits on the first.
    u.machine('pve-b')
    assert.deepEqual(u.pools.demand('on-prem'), {
      pool: 'pve-a',
      reason: 'The pve-a pool is at its 1-machine limit',
      serving: true,
      skipped: [],
    })
    // The later pool cannot start one now: the stage waits on the full one.
    const backing = unitPools([
      { name: 'pve-a', type: 'on-prem', provider: 'proxmox' },
      { name: 'pve-b', type: 'on-prem', provider: 'proxmox' },
    ])
    backing.machine('pve-a')
    backing.backOff('pve-b', 'Backing off b')
    assert.deepEqual(backing.pools.demand('on-prem'), {
      pool: 'pve-a',
      reason: 'The pve-a pool is at its 1-machine limit',
      serving: true,
      skipped: [],
    })
    assert.deepEqual([...u.created, ...backing.created], ['pve-b'])
  })

  it('U3.3 with start false no pool starts a machine, and one that could answers nothing', () => {
    const u = onPrem()
    const entry = { type: 'on-prem', os: 'linux' as const }
    assert.equal(u.pools.starting(entry), false)
    assert.equal(u.pools.demand(entry, false), undefined)
    assert.deepEqual(u.created, [])
    // A pool that cannot serve still says why.
    u.backOff('proxmox-a', 'Backing off a')
    u.backOff('proxmox-b', 'Backing off b')
    assert.equal(u.pools.demand(entry, false)?.reason, 'Backing off b')
    u.master.db
      .prepare(
        "INSERT INTO cloud_machines(pool,state,size,created_at) VALUES('proxmox-b','pairing','s-1vcpu-1gb',0)",
      )
      .run()
    assert.equal(u.pools.starting(entry), true)
    assert.equal(u.pools.starting({ type: 'on-prem', os: 'macos' }), false)
  })

  it('U3.2 reads a host only for an architecture asked, after the type, labels and system match', () => {
    const u = onPrem()
    u.pools.poolsFor({ type: 'on-prem', os: 'linux' })
    u.pools.poolsFor({ type: 'on-prem', os: 'macos', labels: ['big'] })
    assert.deepEqual(u.archReads, [])
    u.pools.poolsFor({ type: 'on-prem', os: 'linux', arch: 'x64' })
    assert.deepEqual(u.archReads, ['proxmox-a-host', 'proxmox-b-host'])
  })

  it('a pool’s live machines and the pools starting one are read through the state index', () => {
    const u = onPrem()
    const plan = (sql: string): string =>
      (
        u.master.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{
          detail: string
        }>
      )
        .map((row) => row.detail)
        .join('; ')
    assert.match(
      plan(
        "SELECT DISTINCT pool FROM cloud_machines WHERE state IN ('creating','pairing')",
      ),
      /cloud_machines_state/,
    )
    assert.match(
      plan(
        "SELECT * FROM cloud_machines WHERE pool='x' AND state IN ('creating','pairing','ready','retiring','snapshotting') ORDER BY id",
      ),
      /cloud_machines_state/,
    )
    u.machine('proxmox-a')
    u.master.db
      .prepare(
        "INSERT INTO cloud_machines(pool,state,size,created_at) VALUES('proxmox-a','destroyed','s-1vcpu-1gb',0)",
      )
      .run()
    assert.deepEqual(
      u.pools.machines('proxmox-a').map((row) => row.state),
      ['ready'],
    )
  })
})

describe('Browser pools: the setting', () => {
  const ALL_ZERO = { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 }
  const account = {
    id: 'do',
    name: 'DigitalOcean',
    provider: 'digitalocean',
    key: 'dop_v1_' + 'a'.repeat(64),
  } as never
  const nomacAccount = {
    id: 'nomac',
    name: 'NoMac',
    provider: 'nomac',
    key: 'nomac-key',
  } as never
  /** pve's facts: set up, with template 9001; any other host is gone. */
  const hosts: VmHostLookup = (fingerprint) =>
    fingerprint === 'pve-fp'
      ? {
          name: 'pve',
          facts: {
            backend: 'proxmox',
            setUp: true,
            maxCpus: 8,
            subscribableGb: 32,
            freeDiskGb: 400,
            images: [
              {
                id: '9001',
                label: 'Ubuntu 24.04',
                os: 'linux',
                ref: 'mason-ubuntu-2404',
                minDiskGb: 3.5,
                pulled: true,
              },
            ],
          } as unknown as VmHostFacts,
        }
      : fingerprint === 'mac-fp'
        ? {
            name: 'macmini',
            facts: {
              backend: 'tart',
              tartVersion: '2.30.0',
              cores: 8,
              subscribableGb: 32,
              freeDiskGb: 400,
              images: [
                {
                  id: 'ubuntu',
                  label: 'Ubuntu 24.04',
                  os: 'linux',
                  minDiskGb: 20,
                },
                {
                  id: 'macos-tahoe-base',
                  label: 'macOS Tahoe',
                  os: 'darwin',
                  minDiskGb: 50,
                },
              ],
            } as unknown as VmHostFacts,
          }
        : undefined
  const tartPool = {
    name: 'p',
    account: 'host:mac-fp',
    image: 'ubuntu',
    cpus: 2,
    memoryGb: 4,
    diskGb: 20,
  }
  const cloudPool = {
    name: 'p',
    account: 'do',
    region: 'sfo3',
    size: 's-1vcpu-2gb',
    image: 'ubuntu-24-04-x64',
  }
  const pvePool = {
    name: 'p',
    account: 'host:pve-fp',
    image: '9001',
    cpus: 1,
    memoryGb: 2,
    diskGb: 20,
  }
  type Saved = CloudSetting['pools'][0]
  /** Saves pools through the `cloud` area over a stored set, with a live-machines stub. */
  const save = (
    pools: Array<Record<string, unknown>>,
    stored?: Saved[],
    live: LiveMachines = () => 0,
    most?: number,
  ): Saved[] =>
    (
      cloudArea(
        () => [account, nomacAccount],
        hosts,
        live,
        (id) => (id === 'nomac' ? most : undefined),
      ).validate({ pools }, stored == null ? undefined : { pools: stored }, {
        actor: admin,
        now: 0,
      }) as unknown as CloudSetting
    ).pools
  const one = (
    pool: Record<string, unknown>,
    stored?: Saved,
    live?: LiveMachines,
  ): Saved => save([pool], stored == null ? undefined : [stored], live)[0]!

  it('keeps counts from 0 to 16 for every set, a missing set 0, and refuses any other count', () => {
    for (const count of [0, 1, 16])
      assert.deepEqual(
        one({ ...cloudPool, browsers: { generic: 1, gpu: count } }).browsers,
        { ...ALL_ZERO, generic: 1, gpu: count },
      )
    assert.deepEqual(one({ ...pvePool, browsers: { hevc: 3 } }).browsers, {
      ...ALL_ZERO,
      hevc: 3,
    })
    for (const count of [17, -1, 1.5, '2'])
      assert.throws(
        () => one({ ...cloudPool, browsers: { gpu: count } }),
        { message: 'Pool p: browsers.gpu is a whole number from 0 to 16' },
        String(count),
      )
    assert.throws(() => one({ ...cloudPool, browsers: 5 }), {
      message:
        'Pool p: browsers is a count for each browser set: generic, gpu, videoDecode, hevc',
    })
  })

  it('refuses a key that is not a set, and stores no browsers when every count is 0', () => {
    assert.throws(() => one({ ...cloudPool, browsers: { webgl: 1 } }), {
      message:
        'Pool p: browsers.webgl is not a browser set; the sets are generic, gpu, videoDecode, hevc',
    })
    for (const browsers of [ALL_ZERO, {}, null]) {
      const made = one({ ...cloudPool, browsers })
      assert.equal('browsers' in made, false)
      assert.equal(isBrowserPool(made), false)
      // A build pool, with a build pool's defaults.
      assert.deepEqual([made.type, made.labels], ['cloud', ['builder']])
    }
  })

  it('refuses a builder or setup label on a browser pool', () => {
    for (const labels of [['builder'], ['setup'], ['chrome', 'setup']])
      for (const pool of [cloudPool, pvePool])
        assert.throws(
          () => one({ ...pool, labels, browsers: { generic: 2 } }),
          {
            message:
              'Pool p: a pool with browsers runs no builds; remove the builder and setup labels',
          },
        )
    assert.deepEqual(
      one({ ...cloudPool, labels: ['chrome'], browsers: { generic: 2 } })
        .labels,
      ['chrome'],
    )
  })

  it('U1 the tester label saves alone or beside builder, on a cloud account and a VM host, and is no pool’s default', () => {
    for (const pool of [cloudPool, pvePool, tartPool])
      for (const labels of [['tester'], ['builder', 'tester']])
        assert.deepEqual(one({ ...pool, labels }).labels, labels)
    assert.deepEqual(one(cloudPool).labels, ['builder'])
    assert.deepEqual(one(pvePool).labels, ['builder', 'setup'])
  })

  it('U1 refuses the tester label on a browser pool and a NoMac pool, naming the pool', () => {
    for (const pool of [cloudPool, pvePool])
      assert.throws(
        () => one({ ...pool, labels: ['tester'], browsers: { generic: 2 } }),
        {
          message:
            'Pool p: a pool with browsers serves no test machines; remove the tester label',
        },
      )
    for (const labels of [['tester'], ['builder', 'tester']])
      assert.throws(() => one({ name: 'p', account: 'nomac', labels }), {
        message:
          'Pool p: a NoMac pool cannot serve test machines; remove the tester label',
      })
  })

  it('U1 a browser or NoMac pool stored with the tester label still saves, and serves no test machines', () => {
    const labels = ['tester']
    const web = {
      ...one({ ...cloudPool, browsers: { generic: 2 } }),
      name: 'web',
      labels,
    }
    const mac = { ...one({ name: 'mac', account: 'nomac' }), labels }
    const saved = save([{ ...web }, { ...mac, ttlMinutes: 30 }], [web, mac])
    assert.deepEqual(
      saved.map((pool) => pool.labels),
      [labels, labels],
    )
    // A tester pool given browsers adds what is refused.
    assert.throws(
      () =>
        one(
          { ...cloudPool, labels, browsers: { generic: 2 } },
          {
            ...one({ ...cloudPool, labels }),
          },
        ),
      /serves no test machines/,
    )
    const u = unitPools(saved)
    assert.deepEqual(u.pools.testerPools(), [])
    // The label means nothing on the Mac's pool: its builds still find it.
    assert.deepEqual(
      u.pools.poolsFor(mac.type).map((pool) => pool.name),
      ['mac'],
    )
  })

  describe('U8 a tester pool’s retirement settings', () => {
    const tester = { labels: ['tester'] }
    const defaults = {
      testerIdleMinutes: 30,
      testerMaxHours: 8,
      testerCpuPercent: 0.5,
      testerSentKbps: 2,
    }
    const macVm = { ...tartPool, image: 'macos-tahoe-base', diskGb: 50 }
    const fields = (pool: PoolSetting): Record<string, unknown> =>
      Object.fromEntries(
        Object.entries(pool).filter(([name]) => name.startsWith('tester')),
      )

    it('save on every Linux tester pool and read back; one left out keeps the stored value, else takes the default', () => {
      const set = {
        testerIdleMinutes: 1440,
        testerMaxHours: 720,
        testerCpuPercent: 2.5,
        testerSentKbps: 100_000,
      }
      for (const pool of [cloudPool, pvePool, tartPool]) {
        assert.deepEqual(fields(one({ ...pool, ...tester })), defaults)
        const saved = one({ ...pool, ...tester, ...set })
        assert.deepEqual(fields(saved), set)
        assert.deepEqual(
          fields(one({ ...pool, ...tester, testerMaxHours: 1 }, saved)),
          { ...set, testerMaxHours: 1 },
        )
        assert.deepEqual(one({ ...saved }, saved), saved)
      }
      // One stored before the settings were made.
      const old = { ...one({ ...cloudPool, ...tester }) }
      for (const name of Object.keys(defaults) as Array<keyof typeof defaults>)
        delete old[name]
      assert.deepEqual(testerSettings(old), defaults)
      assert.deepEqual(fields(one({ ...old }, old)), defaults)
    })

    it('take their ends and nothing past them, naming the field', () => {
      const ends: Array<[string, number[], unknown[], string]> = [
        [
          'testerIdleMinutes',
          [10, 1440],
          [9, 1441, 10.5, 'ten'],
          'whole number from 10 to 1440',
        ],
        [
          'testerMaxHours',
          [1, 720],
          [0, 721, 1.5],
          'whole number from 1 to 720',
        ],
        [
          'testerCpuPercent',
          [0.1, 0.3, 0.5, 2.5, 100],
          [0.05, 101, 0.55, NaN],
          'number from 0.1 to 100, with at most one decimal',
        ],
        [
          'testerSentKbps',
          [2, 100_000],
          [1, 100_001, 2.5],
          'whole number from 2 to 100000',
        ],
      ]
      for (const [field, good, bad, range] of ends) {
        for (const value of good)
          assert.equal(
            fields(one({ ...cloudPool, ...tester, [field]: value }))[field],
            value,
          )
        for (const value of bad)
          assert.throws(
            () => one({ ...cloudPool, ...tester, [field]: value }),
            { message: `Pool p: pool.${field} is a ${range}` },
            `${field} ${String(value)}`,
          )
      }
    })

    it('save the same sent as text, an empty one as left out', () => {
      const text = poolInput({
        ...cloudPool,
        labels: 'tester',
        testerIdleMinutes: '20',
        testerMaxHours: '',
        testerCpuPercent: '0.7',
        testerSentKbps: '9',
      })
      assert.deepEqual(fields(one(text)), {
        testerIdleMinutes: 20,
        testerMaxHours: 8,
        testerCpuPercent: 0.7,
        testerSentKbps: 9,
      })
    })

    it('are refused without the label, and go with it', () => {
      for (const name of Object.keys(defaults))
        for (const pool of [
          cloudPool,
          pvePool,
          { name: 'p', account: 'nomac' },
          { ...cloudPool, browsers: { generic: 2 } },
        ])
          assert.throws(() => one({ ...pool, [name]: 10 }), {
            message: `Pool p: pool.${name} is for a pool labelled tester`,
          })
      const stored = one({ ...cloudPool, ...tester, testerMaxHours: 3 })
      const plain = one({ ...cloudPool, labels: ['builder'] }, stored)
      assert.deepEqual(fields(plain), {})
      assert.equal(testerSettings(plain), undefined)
    })

    it('are the hours alone on a macOS pool', () => {
      assert.deepEqual(fields(one({ ...macVm, ...tester })), {
        testerMaxHours: 8,
      })
      for (const name of [
        'testerIdleMinutes',
        'testerCpuPercent',
        'testerSentKbps',
      ])
        assert.throws(() => one({ ...macVm, ...tester, [name]: 10 }), {
          message: `Pool p: a macOS pool's test machines have no monitor; ${name} does not apply`,
        })
      // A pool that was Linux leaves the other three behind.
      const linux = one({ ...tartPool, ...tester, testerMaxHours: 5 })
      assert.deepEqual(fields(one({ ...macVm, ...tester }, linux)), {
        testerMaxHours: 5,
      })
    })
  })

  it('U2 a NoMac pool’s maximum is what its account runs at once; one set higher before the limit fell may stay or go down', () => {
    const nomac = (maxNodes: number, stored?: Saved, most?: number): number =>
      save(
        [{ name: 'p', account: 'nomac', maxNodes }],
        stored == null ? undefined : [stored],
        undefined,
        most,
      )[0]!.maxNodes
    const over = (most: number): { message: string } => ({
      message: `Pool p: pool.maxNodes is a whole number from 1 to ${most}`,
    })
    assert.throws(() => nomac(3, undefined, 2), over(2))
    assert.equal(nomac(3, undefined, 10), 3)
    assert.throws(() => nomac(11, undefined, 10), over(10))
    // Not said yet, or not to be had: no pool is refused for it.
    assert.equal(nomac(6), 6)
    const six = one({ name: 'p', account: 'nomac', maxNodes: 6 })
    assert.equal(nomac(6, six, 4), 6)
    assert.equal(nomac(5, six, 4), 5)
    assert.throws(() => nomac(7, six, 4), over(6))
    // A pool set to two stays at two until its owner raises it.
    const two = one({ name: 'p', account: 'nomac', maxNodes: 2 })
    assert.equal(nomac(two.maxNodes, two, 10), 2)
    assert.equal(nomac(3, two, 10), 3)
    // Another account's number is not this one's to keep.
    const droplets = one({ ...cloudPool, maxNodes: 50 })
    assert.throws(() => nomac(5, droplets, 4), over(4))
  })

  it('U1 a maximum is any whole number of at least 1, but two for macOS VMs', () => {
    const macVm = { ...tartPool, image: 'macos-tahoe-base', diskGb: 50 }
    for (const pool of [
      cloudPool,
      pvePool,
      tartPool,
      { ...cloudPool, browsers: { generic: 1 } },
    ]) {
      const saved = one({ ...pool, maxNodes: 200 })
      assert.equal(saved.maxNodes, 200)
      // Read back and saved again, its host asked for or not.
      assert.equal(one({ ...pool, maxNodes: 200 }, saved).maxNodes, 200)
      assert.equal(one({ ...pool, maxNodes: 300 }, saved).maxNodes, 300)
      for (const maxNodes of [0, -1, 1.5])
        assert.throws(() => one({ ...pool, maxNodes }), {
          message: 'Pool p: pool.maxNodes is a whole number of at least 1',
        })
      // Past what a number holds exactly, the refusal names the bound.
      assert.throws(() => one({ ...pool, maxNodes: 1e16 }), {
        message: `Pool p: pool.maxNodes is a whole number from 1 to ${Number.MAX_SAFE_INTEGER}`,
      })
    }
    const saved = one({ ...macVm, maxNodes: 2 })
    assert.equal(saved.maxNodes, 2)
    for (const stored of [undefined, saved])
      assert.throws(() => one({ ...macVm, maxNodes: 3 }, stored), {
        message: 'Pool p: pool.maxNodes is a whole number from 1 to 2',
      })
    assert.equal(poolCap('amazon', 'linux'), undefined)
    assert.equal(poolCap('proxmox', 'linux'), undefined)
    assert.equal(poolCap('tart', 'linux'), undefined)
    assert.equal(poolCap('tart', 'darwin'), 2)
    assert.equal(poolCap('nomac', 'darwin'), undefined)
    assert.equal(poolCap('nomac', 'darwin', { stored: 6 }), undefined)
    assert.equal(poolCap('nomac', 'darwin', { most: 10, stored: 2 }), 10)
  })

  it('gives a browser pool no labels and the browsers type unless it was a browser pool already', () => {
    const read = (pool: Saved): unknown => [pool.type, pool.labels]
    // New, on each path.
    const made = one({ ...pvePool, browsers: { generic: 2 } })
    assert.deepEqual(read(made), ['browsers', []])
    assert.equal(isBrowserPool(made), true)
    assert.deepEqual(read(one({ ...cloudPool, browsers: { generic: 2 } })), [
      'browsers',
      [],
    ])
    // A stored build pool turned browser pool: its type and labels go.
    const build = one({ ...pvePool, type: 'linux', labels: ['builder'] })
    assert.deepEqual(read(build), ['linux', ['builder']])
    assert.deepEqual(read(one({ ...pvePool, browsers: { gpu: 1 } }, build)), [
      'browsers',
      [],
    ])
    // A stored browser pool keeps its type; labels left out are none.
    const named = one({
      ...cloudPool,
      type: 'chrome',
      labels: ['web'],
      browsers: { generic: 2 },
    })
    assert.deepEqual(read(named), ['chrome', ['web']])
    assert.deepEqual(read(one({ ...cloudPool, browsers: { gpu: 1 } }, named)), [
      'chrome',
      [],
    ])
    // A given type is kept.
    assert.deepEqual(
      read(one({ ...cloudPool, type: 'web', browsers: { gpu: 1 } }, named)),
      ['web', []],
    )
  })

  it('refuses a switch between build and browser pool while machines live, asking for the rows of the new role', () => {
    const calls: Array<[string, boolean]> = []
    const live =
      (n: number): LiveMachines =>
      (pool, browsers) => {
        calls.push([pool, browsers])
        return n
      }
    const build = one(cloudPool)
    const browser = one({ ...cloudPool, browsers: { generic: 2 } })
    const refusal = {
      message:
        'Pool p: it has 1 live machines; wait for them to retire before changing whether it offers browsers',
    }
    // Build to browser, and back.
    assert.throws(
      () => one({ ...cloudPool, browsers: { generic: 2 } }, build, live(1)),
      refusal,
    )
    assert.throws(() => one(cloudPool, browser, live(1)), refusal)
    assert.deepEqual(calls, [
      ['p', true],
      ['p', false],
    ])
    // With none live, both are allowed.
    assert.equal(
      isBrowserPool(
        one({ ...cloudPool, browsers: { generic: 2 } }, build, live(0)),
      ),
      true,
    )
    assert.equal(isBrowserPool(one(cloudPool, browser, live(0))), false)
    // A pool with no stored entry asks with its role, and is refused when
    // rows of the other role live.
    calls.length = 0
    assert.throws(
      () => one({ ...cloudPool, browsers: { generic: 2 } }, undefined, live(1)),
      refusal,
    )
    assert.throws(() => one(cloudPool, undefined, live(1)), refusal)
    assert.deepEqual(calls, [
      ['p', true],
      ['p', false],
    ])
    // A stored pool that keeps its role is not asked about.
    calls.length = 0
    one({ ...cloudPool, maxNodes: 2 }, build, live(5))
    one({ ...cloudPool, browsers: { gpu: 1 } }, browser, live(5))
    assert.deepEqual(calls, [])
    // A save names the pool that cannot change, among the rest.
    assert.throws(
      () =>
        save(
          [
            { ...cloudPool, name: 'q' },
            { ...cloudPool, browsers: { generic: 1 } },
          ],
          [{ ...build, name: 'q' }, build],
          (pool) => (pool === 'p' ? 3 : 0),
        ),
      {
        message:
          'Pool p: it has 3 live machines; wait for them to retire before changing whether it offers browsers',
      },
    )
  })

  it('counts a pool’s live machines as the rows a browser pool would change, and none for a build pool', () => {
    const u = unitPools([{ name: 'p', type: 'on-prem', provider: 'proxmox' }])
    u.machine('p')
    u.starting('p')
    u.master.db
      .prepare(
        "INSERT INTO cloud_machines(pool,state,size,created_at) VALUES('p','destroyed','s-1vcpu-1gb',0)",
      )
      .run()
    u.machine('q')
    assert.equal(u.pools.liveMachines('p', true), 2)
    assert.equal(u.pools.liveMachines('p', false), 0)
    assert.equal(u.pools.liveMachines('none', true), 0)
  })

  it('takes a kept host pool’s counts from the input, not the stored pool', () => {
    // pve2 is gone: only a pool kept as stored saves.
    const stored = {
      ...one({ ...pvePool, browsers: { generic: 2 } }),
      account: 'host:pve2-fp',
    }
    const kept = { ...pvePool, account: 'host:pve2-fp' }
    assert.deepEqual(one({ ...kept, browsers: { gpu: 1 } }, stored).browsers, {
      ...ALL_ZERO,
      gpu: 1,
    })
    // Left out, it is a build pool again (none of its machines live),
    // with the labels given, and a new pool's type, not `browsers`.
    const build = one({ ...kept, labels: [] }, stored)
    assert.equal(isBrowserPool(build), false)
    assert.equal(build.type, 'on-prem')
    assert.deepEqual(build.labels, [])
    // Given no type and no labels either, it takes a new pool's: a VM
    // host's builds and runs setup, a cloud account's builds.
    const fresh = one(kept, stored)
    assert.equal(fresh.type, 'on-prem')
    assert.deepEqual(fresh.labels, ['builder', 'setup'])
    const cloudStored = one({ ...cloudPool, browsers: { generic: 1 } })
    const cloudBuild = one(cloudPool, cloudStored)
    assert.notEqual(cloudBuild.type, 'browsers')
    assert.deepEqual(cloudBuild.labels, ['builder'])
    // A build pool keeps its own type and labels.
    const own = { ...stored, browsers: undefined, type: 'gpu', labels: ['x'] }
    const again = one(kept, own)
    assert.deepEqual([again.type, again.labels], ['gpu', ['x']])
    // A stored build pool's kept shape takes counts too.
    assert.deepEqual(
      one(
        { ...kept, browsers: { hevc: 1 } },
        { ...stored, browsers: undefined },
      ).browsers,
      { ...ALL_ZERO, hevc: 1 },
    )
  })

  it('skips a browser pool in poolsFor and setupAnswer, before a matching build pool that still starts', async () => {
    const u = unitPools([
      {
        name: 'browsers',
        type: 'on-prem',
        provider: 'proxmox',
        // Stored by hand: a save refuses setup on a browser pool.
        labels: ['setup'],
        browsers: { ...ALL_ZERO, generic: 2 },
      },
      {
        name: 'builds',
        type: 'on-prem',
        provider: 'proxmox',
        labels: ['setup'],
      },
    ])
    assert.deepEqual(
      u.pools.poolsFor({ type: 'on-prem' }).map((pool) => pool.name),
      ['builds'],
    )
    assert.deepEqual(u.pools.poolsFor({ type: 'browsers' }), [])
    assert.equal(u.pools.setupAnswer()?.pool, 'builds')
    assert.equal(u.pools.demand({ type: 'on-prem' })?.pool, 'builds')
    await Promise.resolve()
    assert.equal(u.created.includes('browsers'), false)
    assert.equal(u.created.includes('builds'), true)
  })

  it('lists each pool’s browsers', () => {
    const u = unitPools([
      {
        name: 'browsers',
        type: 'browsers',
        provider: 'proxmox',
        browsers: { ...ALL_ZERO, gpu: 3 },
      },
      { name: 'builds', type: 'on-prem', provider: 'proxmox' },
    ])
    const listed = u.pools.listing()
    assert.deepEqual(listed[0]!.browsers, { ...ALL_ZERO, gpu: 3 })
    assert.equal('browsers' in listed[1]!, false)
    // As the page reads it.
    assert.deepEqual(asPools(JSON.parse(JSON.stringify(listed)))[0]!.browsers, {
      ...ALL_ZERO,
      gpu: 3,
    })
  })

  it('passes a request body’s browsers through as the form sends it', () => {
    assert.deepEqual(poolInput({ ...pvePool, browsers: { generic: 2 } }), {
      ...pvePool,
      browsers: { generic: 2 },
    })
  })

  it('reads every new optional field in the shared types, and an old answer without them', () => {
    const old = {
      name: 'p',
      type: 'on-prem',
      account: 'host:pve-fp',
      region: 'local',
      size: '1c-2g-20d',
      image: '9001',
      labels: [],
      maxNodes: 1,
      slots: 1,
      ttlMinutes: 60,
      maxHoursPerNode: 24,
      machines: [{ id: 1, state: 'ready' }],
    }
    const read = asPool(old)
    assert.equal(read.browsers, undefined)
    assert.equal(read.browserProbe, undefined)
    assert.equal(read.machines[0]!.browsers, undefined)
    assert.equal(asPoolSaveAnswer(old).warnings, undefined)
    const full = {
      ...old,
      browsers: { ...ALL_ZERO, generic: 2 },
      browserProbe: {
        supported: ['generic'],
        browser: 'Chrome/158.0.7300.0',
        at: 1,
      },
      machines: [
        {
          id: 1,
          state: 'ready',
          browsers: {
            offered: { ...ALL_ZERO, generic: 2 },
            leased: { ...ALL_ZERO, generic: 1 },
          },
        },
      ],
      warnings: ['The p pool’s machines last offered Generic only'],
    }
    const answer = asPoolSaveAnswer(full)
    assert.deepEqual(answer.browsers, full.browsers)
    assert.deepEqual(answer.browserProbe, full.browserProbe)
    assert.deepEqual(answer.machines[0]!.browsers, full.machines[0]!.browsers)
    assert.deepEqual(answer.warnings, full.warnings)
    assert.throws(() =>
      asPool({ ...old, browserProbe: { supported: ['webgl'], at: 1 } }),
    )
    // A browser pool's request leaves type and labels out.
    const request: PoolRequest = {
      account: 'host:pve-fp',
      name: 'p',
      image: '9001',
      maxNodes: 1,
      slots: 1,
      ttlMinutes: 60,
      maxHoursPerNode: 24,
      browsers: { generic: 2 },
    }
    assert.deepEqual(
      JSON.parse(JSON.stringify(asPoolRequest(request))),
      request,
    )
    assert.deepEqual(
      asPoolRequest({ ...request, type: 'linux', labels: ['builder'] }).labels,
      ['builder'],
    )
    // A pool machine's node names its pool; another node's view does not.
    const view = {
      node: {
        fingerprint: 'fp-m1',
        name: 'm-1',
        role: 'worker',
        connected: true,
      },
      probe: null,
      sets: { ...ALL_ZERO, generic: 2 },
      supported: ['generic'],
      withdrawn: [],
      total: 2,
      applied: null,
      pending: false,
    }
    assert.equal(asNodeBrowsersView(view).pool, undefined)
    assert.equal(
      asNodeBrowsersView({ ...view, pool: 'pve-browsers' }).pool,
      'pve-browsers',
    )
    const wait = {
      set: 'gpu',
      reason: 'Starting 1 pve-browsers machine',
      pool: 'pve-browsers',
      waitedSec: 3,
      deadline: '2026-12-18T20:00:00.000Z',
    }
    assert.deepEqual(asLeaseWait(wait), wait)
    assert.deepEqual(asLeaseWaitAnswer({ ok: true, wait }).wait, wait)
    assert.equal(asLeaseWait({ ...wait, pool: undefined }).pool, undefined)
    assert.throws(() => asLeaseWait({ ...wait, set: 'webgl' }))
    assert.equal(
      leaseWaitPath('e2/1'),
      '/api/v2/test-devices/leases/waits/e2%2F1',
    )
  })
})

describe('Browser pools: pool-owned machines', () => {
  const ALL_ZERO = { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 }
  /** Adds a machine row: its pool, state, node and whether it is a browser machine. */
  const row = (
    u: UnitPools,
    pool: string,
    state: string,
    fingerprint: string | null,
    browsers: 0 | 1,
  ): void => {
    u.master.db
      .prepare(
        "INSERT INTO cloud_machines(pool,state,size,created_at,fingerprint,browsers) VALUES(?,?,'s-1vcpu-1gb',0,?,?)",
      )
      .run(pool, state, fingerprint, browsers)
  }

  it('counts the live rows whose role differs, names a browser machine’s pool, and lists the ready ones', () => {
    const u = unitPools([
      {
        name: 'web',
        type: 'browsers',
        provider: 'proxmox',
        browsers: { ...ALL_ZERO, generic: 2 },
      },
      { name: 'linux', type: 'linux', provider: 'proxmox' },
    ])
    row(u, 'web', 'ready', 'fp-web-1', 1)
    row(u, 'web', 'pairing', null, 1)
    row(u, 'web', 'destroyed', 'fp-web-old', 1)
    row(u, 'linux', 'ready', 'fp-linux-1', 0)
    row(u, 'linux', 'destroyed', 'fp-linux-old', 0)
    // A row of the other role is one a save would change.
    assert.equal(u.pools.liveMachines('web', true), 0)
    assert.equal(u.pools.liveMachines('web', false), 2)
    assert.equal(u.pools.liveMachines('linux', true), 1)
    assert.equal(u.pools.liveMachines('linux', false), 0)
    assert.equal(u.pools.ownerOf('fp-web-1'), 'web')
    // A destroyed browser machine, and a build machine, are no pool's.
    assert.equal(u.pools.ownerOf('fp-web-old'), undefined)
    assert.equal(u.pools.ownerOf('fp-linux-1'), undefined)
    assert.deepEqual(u.pools.browserNodes(), ['fp-web-1'])
    // Its pool removed: it is still the pool's, until it retires.
    u.setting.pools = u.setting.pools.filter((pool) => pool.name !== 'web')
    assert.equal(u.pools.ownerOf('fp-web-1'), 'web')
    assert.deepEqual(u.pools.browserNodes(), ['fp-web-1'])
  })

  it('takes a removed pool back only with the role its live machines have, through cloudArea and the runtime’s closure', () => {
    const u = unitPools([])
    row(u, 'web', 'ready', 'fp-web-1', 1)
    row(u, 'linux', 'ready', 'fp-linux-1', 0)
    const account = {
      id: 'do',
      name: 'DigitalOcean',
      provider: 'digitalocean',
      key: 'dop_v1_' + 'a'.repeat(64),
    } as never
    const area = cloudArea(
      () => [account],
      undefined,
      (pool, browsers) => u.pools.liveMachines(pool, browsers),
    )
    const base = {
      account: 'do',
      region: 'sfo3',
      size: 's-1vcpu-2gb',
      image: 'ubuntu-24-04-x64',
    }
    // Neither pool is stored any more: both were removed while their machines live.
    const save = (pool: Record<string, unknown>): unknown =>
      area.validate({ pools: [pool] }, { pools: [] }, { actor: admin, now: 0 })
    const refusal = (name: string): { message: string } => ({
      message: `Pool ${name}: it has 1 live machines; wait for them to retire before changing whether it offers browsers`,
    })
    save({ ...base, name: 'web', browsers: { generic: 2 } })
    assert.throws(() => save({ ...base, name: 'web' }), refusal('web'))
    save({ ...base, name: 'linux' })
    assert.throws(
      () => save({ ...base, name: 'linux', browsers: { generic: 1 } }),
      refusal('linux'),
    )
  })

  it('installs Chrome’s libraries on a Linux browser pool machine’s first boot only, after git', () => {
    const u = unitPools([])
    const installer = { repository: 'EdgeApp/mason', version: '2.12.0' }
    const browser = u.pools.userData(installer, '{}', 1, true)
    assert(
      browser.startsWith(
        `#!/bin/bash\nset -euo pipefail\n${INSTALL_GIT}\n${INSTALL_BROWSER_LIBS}\n${ALLOW_CHROMIUM_USERNS}\nif [ "$(readlink`,
      ),
      browser,
    )
    // A browser machine still runs a worker with the pool's slots, 1–64.
    assert.match(browser, / --slots 1\n/)
    for (const build of [
      u.pools.userData(installer, '{}', 1),
      u.pools.userData(installer, '{}', 1, false),
    ]) {
      assert(!build.includes('libnss3'))
      assert(!build.includes('mason-chromium'))
      assert(
        build.startsWith(
          `#!/bin/bash\nset -euo pipefail\n${INSTALL_GIT}\nif [ "$(readlink`,
        ),
      )
    }
    assert(!u.pools.macUserData(installer, '{}', 1).includes('libnss3'))
    assert(!u.pools.nomacUserData(installer, '{}', 1).includes('libnss3'))
  })

  it('installs the apt list, with the sound library the release names, or the dnf list, name for name; skips what is installed, waits for the dpkg lock, and tries the list update again', () => {
    const bin = mkdtempSync(path.join(os.tmpdir(), 'mason-browser-libs-'))
    const calls = path.join(bin, 'calls')
    const tool = (name: string, status = 0): void => {
      writeFileSync(
        path.join(bin, name),
        `#!/bin/sh\necho "${name} $*" >> ${calls}\nexit ${status}\n`,
      )
      chmodSync(path.join(bin, name), 0o755)
    }
    const boot = (expected = 0): string[] => {
      writeFileSync(calls, '')
      const done = spawnSync(
        '/bin/bash',
        ['-c', `set -euo pipefail\n${INSTALL_BROWSER_LIBS}`],
        { env: { PATH: bin }, encoding: 'utf8' },
      )
      assert.equal(done.status, expected, done.stderr)
      return readFileSync(calls, 'utf8').trim().split('\n')
    }
    const APT =
      'libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libgbm1 libgtk-3-0 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libpango-1.0-0 libcairo2 fonts-liberation fonts-noto-color-emoji'
    const DNF =
      'nss atk at-spi2-atk cups-libs libdrm mesa-libgbm gtk3 libxkbcommon libXcomposite libXdamage libXfixes libXrandr pango cairo alsa-lib liberation-fonts google-noto-color-emoji-fonts'
    const LOCK = '-o DPkg::Lock::Timeout=300'
    // Fedora.
    tool('dnf')
    assert.deepEqual(boot(), [`dnf install -y -q ${DNF}`])
    // A Fedora machine that has them installs nothing.
    tool('rpm')
    assert.deepEqual(boot(), [`rpm -q ${DNF}`])
    // Ubuntu 24.04 and Debian 13 have libasound2t64.
    tool('apt-get')
    tool('apt-cache')
    assert.deepEqual(boot(), [
      `apt-get ${LOCK} update -q`,
      'apt-cache show libasound2t64',
      `apt-get ${LOCK} install -y -q ${APT} libasound2t64`,
    ])
    // Debian 12 does not.
    tool('apt-cache', 100)
    assert.deepEqual(
      boot().at(-1),
      `apt-get ${LOCK} install -y -q ${APT} libasound2`,
    )
    // A clone of the pool's snapshot has them: no update, no install. On
    // Ubuntu 24.04 and Debian 13 several are t64 packages that dpkg -s
    // does not find under the old names, so the shared objects are read
    // from the linker cache, and only the fonts asked of dpkg.
    const SOS = [
      'libnss3.so',
      'libatk-1.0.so.0',
      'libatk-bridge-2.0.so.0',
      'libcups.so.2',
      'libdrm.so.2',
      'libgbm.so.1',
      'libgtk-3.so.0',
      'libxkbcommon.so.0',
      'libXcomposite.so.1',
      'libXdamage.so.1',
      'libXfixes.so.3',
      'libXrandr.so.2',
      'libpango-1.0.so.0',
      'libcairo.so.2',
      'libasound.so.2',
    ]
    const cache = (sos: string[]): void => {
      writeFileSync(
        path.join(bin, 'ldconfig'),
        `#!/bin/sh\nprintf '%d libs found in cache\\n' ${sos.length}\n${sos
          .map(
            (so) =>
              `printf '\\t${so} (libc6,x86-64) => /lib/x86_64-linux-gnu/${so}\\n'`,
          )
          .join('\n')}\n`,
      )
      chmodSync(path.join(bin, 'ldconfig'), 0o755)
    }
    const FONTS = 'fonts-liberation fonts-noto-color-emoji'
    writeFileSync(
      path.join(bin, 'dpkg'),
      `#!/bin/sh\necho "dpkg $*" >> ${calls}\ncase "$*" in *libgtk-3-0*|*libatk1.0-0*|*libcups2*) exit 1;; esac\n`,
    )
    chmodSync(path.join(bin, 'dpkg'), 0o755)
    cache(SOS)
    assert.deepEqual(boot(), [`dpkg -s ${FONTS}`])
    // One shared object missing, or the fonts: the update and the install.
    cache(SOS.filter((so) => so !== 'libgtk-3.so.0'))
    assert.equal(
      boot().at(-1),
      `apt-get ${LOCK} install -y -q ${APT} libasound2`,
    )
    cache(SOS)
    tool('dpkg', 1)
    assert.equal(
      boot().at(-1),
      `apt-get ${LOCK} install -y -q ${APT} libasound2`,
    )
    // A list update that fails is tried again 15 s later, up to 10 times.
    tool('dpkg', 1)
    tool('sleep')
    const counter = path.join(bin, 'updates')
    writeFileSync(counter, '0\n')
    writeFileSync(
      path.join(bin, 'apt-get'),
      `#!/bin/sh\necho "apt-get $*" >> ${calls}\nif [ "$3" = update ]; then read n < ${counter}; n=$((n + 1)); echo $n > ${counter}; [ "$n" -ge 3 ] || exit 100; fi\n`,
    )
    assert.deepEqual(
      boot().filter((line) => !line.startsWith('dpkg')),
      [
        `apt-get ${LOCK} update -q`,
        'sleep 15',
        `apt-get ${LOCK} update -q`,
        'sleep 15',
        `apt-get ${LOCK} update -q`,
        'apt-cache show libasound2t64',
        `apt-get ${LOCK} install -y -q ${APT} libasound2`,
      ],
    )
    // Ten failed updates end the first boot.
    tool('apt-get', 100)
    const failed = boot(1)
    assert.equal(
      failed.filter((line) => line === `apt-get ${LOCK} update -q`).length,
      10,
    )
    assert(!failed.some((line) => line.includes('install')), failed.join('\n'))
  })

  it('gives the engine’s Chromium download the user namespace Ubuntu’s AppArmor withholds, only where it does', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mason-chromium-userns-'))
    const bin = path.join(root, 'bin')
    const knob = path.join(root, 'restrict')
    const profiles = path.join(root, 'apparmor.d')
    mkdirSync(bin)
    mkdirSync(profiles)
    const calls = path.join(root, 'calls')
    writeFileSync(
      path.join(bin, 'apparmor_parser'),
      `#!/bin/sh\necho "apparmor_parser $*" >> ${calls}\n`,
    )
    chmodSync(path.join(bin, 'apparmor_parser'), 0o755)
    const script = ALLOW_CHROMIUM_USERNS.replace(
      '/proc/sys/kernel/apparmor_restrict_unprivileged_userns',
      knob,
    ).replaceAll('/etc/apparmor.d', profiles)
    const boot = (): string[] => {
      writeFileSync(calls, '')
      const done = spawnSync(
        '/bin/bash',
        ['-c', `set -euo pipefail\n${script}`],
        {
          env: { PATH: `${bin}:/bin:/usr/bin` },
          encoding: 'utf8',
        },
      )
      assert.equal(done.status, 0, done.stderr)
      return readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean)
    }
    // No AppArmor restriction (Debian, Fedora, or no AppArmor): nothing.
    assert.deepEqual(boot(), [])
    writeFileSync(knob, '0\n')
    assert.deepEqual(boot(), [])
    assert.deepEqual(readdirSync(profiles), [])
    // Ubuntu 24.04: the profile, loaded.
    writeFileSync(knob, '1\n')
    const profile = path.join(profiles, 'mason-chromium')
    assert.deepEqual(boot(), [`apparmor_parser -r ${profile}`])
    const text = readFileSync(profile, 'utf8')
    assert.match(
      text,
      /^profile mason-chromium \/var\/lib\/mason\/\.maestro-d\/browsers\/\*\/chrome flags=\(unconfined\) \{\n {2}userns,\n/m,
    )
  })
})

describe('Browser pools: the probe record', () => {
  const ALL_ZERO = { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 }
  const CHECKED = '2026-12-13T00:05:00.000Z'
  /** A finished probe: what it found, ended at `checkedAt`. */
  const probe = (
    state: BrowserProbe['state'],
    found: Partial<Pick<BrowserProbe, 'gpu' | 'videoDecode' | 'hevc'>> = {},
    checkedAt = CHECKED,
  ): BrowserProbe => ({
    state,
    ...(state === 'ok' || state === 'checking'
      ? { source: 'chromium', browser: 'Chrome/131.0.6778.86' }
      : {}),
    gpu: false,
    videoDecode: false,
    hevc: false,
    ...found,
    checkedAt,
  })
  /** Pools with one browser pool `web` and its machine `fp-web` on the pool's image and size. */
  const browserPools = (
    browsers: Record<string, number> = { generic: 2 },
  ): UnitPools => {
    const u = unitPools([
      {
        name: 'web',
        type: 'browsers',
        provider: 'digitalocean',
        browsers: { ...ALL_ZERO, ...browsers },
      },
      { name: 'linux', type: 'linux', provider: 'digitalocean' },
    ])
    machine(u, 'web', 'fp-web')
    return u
  }
  /** A machine row of a pool, ready, on an image and size (the pool's by default). */
  const machine = (
    u: UnitPools,
    pool: string,
    fingerprint: string,
    extra: { image?: string; size?: string; browsers?: 0 | 1 } = {},
  ): void => {
    u.master.db
      .prepare(
        "INSERT INTO cloud_machines(pool,state,size,image,created_at,fingerprint,browsers) VALUES(?,'ready',?,?,0,?,?)",
      )
      .run(
        pool,
        extra.size ?? 's-1vcpu-1gb',
        extra.image ?? 'ubuntu-24-04-x64',
        fingerprint,
        extra.browsers ?? 1,
      )
  }
  const web = (u: UnitPools): PoolSetting => u.pools.pool('web')!
  const records = (u: UnitPools): Json[] =>
    u.master.db
      .prepare('SELECT * FROM pool_browser_probes ORDER BY pool')
      .all()
      .map((row) => ({ ...row }))

  it('records a pool machine’s finished probe, and not a checking one', () => {
    const u = browserPools()
    assert.equal(u.pools.browserSupport(web(u)), undefined)
    u.pools.recordProbe('fp-web', probe('checking'))
    assert.deepEqual(records(u), [])
    u.pools.recordProbe('fp-web', probe('ok', { gpu: true }))
    assert.deepEqual(records(u), [
      {
        pool: 'web',
        image: 'ubuntu-24-04-x64',
        size: 's-1vcpu-1gb',
        supported: '["generic","gpu"]',
        browser: 'Chrome/131.0.6778.86',
        at: Date.parse(CHECKED),
      },
    ])
    assert.deepEqual(u.pools.browserSupport(web(u)), ['generic', 'gpu'])
    // The latest finished probe replaces it: one that found no browser
    // supports nothing.
    const later = '2026-12-13T00:06:00.000Z'
    u.pools.recordProbe('fp-web', probe('noBrowser', {}, later))
    assert.deepEqual(u.pools.browserSupport(web(u)), [])
    assert.equal(records(u)[0].browser, null)
    // One that failed (no launch answered) is no record: the last stays.
    u.pools.recordProbe(
      'fp-web',
      probe('failed', {}, '2026-12-13T00:07:00.000Z'),
    )
    assert.equal(records(u)[0].at, Date.parse(later))
    assert.deepEqual(u.pools.browserSupport(web(u)), [])
    // An older probe (a node reporting again after a restart) leaves it.
    u.pools.recordProbe('fp-web', probe('ok', { gpu: true }))
    assert.deepEqual(u.pools.browserSupport(web(u)), [])
    // A probe with no end time is recorded at the master's time.
    const untimed = browserPools()
    untimed.pools.recordProbe('fp-web', {
      ...probe('ok'),
      checkedAt: undefined,
    })
    assert.equal(records(untimed)[0].at, Date.UTC(2026, 11, 13))
    assert.deepEqual(untimed.pools.browserSupport(web(untimed)), ['generic'])
  })

  it('a failed probe leaves a pool open; one that found no browser rules it out only while a machine made before it lives, so a later lease starts one to probe again', () => {
    const u = browserPools()
    const at = Date.parse(CHECKED)
    // A failed probe first: no record, and every lease is tried.
    u.pools.recordProbe('fp-web', probe('failed'))
    assert.deepEqual(records(u), [])
    assert.equal(u.pools.ruledOut(web(u), 'generic'), undefined)
    // No browser found, while the machine that found it lives: ruled out.
    u.pools.recordProbe('fp-web', probe('noBrowser'))
    assert.equal(
      u.pools.ruledOut(web(u), 'generic'),
      "The web pool's machines found no browser",
    )
    // That machine retires: the pool is tried again.
    u.master.db
      .prepare(
        "UPDATE cloud_machines SET state='destroyed' WHERE fingerprint=?",
      )
      .run('fp-web')
    assert.equal(u.pools.browserSupport(web(u)), undefined)
    assert.equal(u.pools.ruledOut(web(u), 'generic'), undefined)
    // A machine started for it after the record does not revive the record.
    u.master.db
      .prepare(
        "INSERT INTO cloud_machines(pool,state,size,image,created_at,fingerprint,browsers) VALUES('web','creating','s-1vcpu-1gb','ubuntu-24-04-x64',?,'fp-web-2',1)",
      )
      .run(at + 60_000)
    assert.equal(u.pools.ruledOut(web(u), 'generic'), undefined)
    // Its own probe decides: no browser again rules the pool out.
    u.pools.recordProbe(
      'fp-web-2',
      probe('noBrowser', {}, new Date(at + 120_000).toISOString()),
    )
    assert.equal(
      u.pools.ruledOut(web(u), 'generic'),
      "The web pool's machines found no browser",
    )
    // A record that supports a set is kept with no machine live.
    u.pools.recordProbe(
      'fp-web-2',
      probe('ok', {}, new Date(at + 180_000).toISOString()),
    )
    u.master.db.prepare("UPDATE cloud_machines SET state='destroyed'").run()
    assert.deepEqual(u.pools.browserSupport(web(u)), ['generic'])
  })

  it('records nothing from a machine of another image or size, a build machine, another node, or a removed pool', () => {
    const u = browserPools()
    machine(u, 'web', 'fp-old-image', { image: 'debian-12-x64' })
    machine(u, 'web', 'fp-old-size', { size: 's-2vcpu-4gb' })
    machine(u, 'linux', 'fp-linux', { browsers: 0 })
    for (const fingerprint of [
      'fp-old-image',
      'fp-old-size',
      'fp-linux',
      'fp-none',
    ])
      u.pools.recordProbe(fingerprint, probe('ok'))
    assert.deepEqual(records(u), [])
    u.setting.pools = u.setting.pools.filter((pool) => pool.name !== 'web')
    u.pools.recordProbe('fp-web', probe('ok'))
    assert.deepEqual(records(u), [])
  })

  it('prunes a record when its pool changes image or size or is removed, on a pass too', async () => {
    const u = browserPools()
    u.pools.recordProbe('fp-web', probe('ok'))
    // An edit that keeps the image and size keeps the record.
    u.setting.pools = u.setting.pools.map((pool) =>
      pool.name === 'web' ? { ...pool, maxNodes: 3 } : pool,
    )
    u.pools.pruneProbes()
    assert.equal(records(u).length, 1)
    // Another size: the record no longer shows, and is pruned.
    u.setting.pools = u.setting.pools.map((pool) =>
      pool.name === 'web' ? { ...pool, size: 's-2vcpu-4gb' } : pool,
    )
    assert.equal(u.pools.browserSupport(web(u)), undefined)
    u.pools.pruneProbes()
    assert.deepEqual(records(u), [])
    // Another image, through a pass.
    machine(u, 'web', 'fp-web-2', { size: 's-2vcpu-4gb' })
    u.pools.recordProbe('fp-web-2', probe('ok'))
    assert.equal(records(u).length, 1)
    u.setting.pools = u.setting.pools.map((pool) =>
      pool.name === 'web' ? { ...pool, image: 'debian-12-x64' } : pool,
    )
    await u.pools.tick()
    assert.deepEqual(records(u), [])
    // Removed.
    u.setting.pools = u.setting.pools.map((pool) =>
      pool.name === 'web' ? { ...pool, image: 'ubuntu-24-04-x64' } : pool,
    )
    u.pools.recordProbe('fp-web-2', probe('ok'))
    assert.equal(records(u).length, 1)
    u.setting.pools = u.setting.pools.filter((pool) => pool.name !== 'web')
    u.pools.pruneProbes()
    assert.deepEqual(records(u), [])
    // Nothing to prune is no write.
    u.pools.pruneProbes()
  })

  it('rules a pool out for a set with each of the three reasons, never an empty feature list, and tries it before any record', () => {
    const u = browserPools({ generic: 2, gpu: 1 })
    // No record yet: every set its counts offer is tried.
    for (const set of BROWSER_SETS)
      assert.equal(u.pools.ruledOut(web(u), set), undefined)
    // Generic only: a GPU request is ruled out; generic is not.
    u.pools.recordProbe('fp-web', probe('ok'))
    assert.equal(
      u.pools.ruledOut(web(u), 'gpu'),
      "The web pool's machines offer Generic only (no GPU)",
    )
    assert.equal(u.pools.ruledOut(web(u), 'generic'), undefined)
    assert.equal(
      u.pools.ruledOut(web(u), 'videoDecode'),
      undefined,
      'its own counts do not offer video decode',
    )
    // GPU only, against a generic request: its GPU browsers need GPU.
    const gpu = browserPools({ gpu: 1 })
    gpu.pools.recordProbe('fp-web', probe('ok'))
    assert.equal(
      gpu.pools.ruledOut(web(gpu), 'generic'),
      "The web pool's machines offer no browsers: its GPU browsers need GPU, which its machines lack",
    )
    // Two sets asked, neither supported: both named, each feature once.
    const both = browserPools({ gpu: 1, hevc: 1 })
    both.pools.recordProbe('fp-web', probe('ok'))
    assert.equal(
      both.pools.ruledOut(web(both), 'gpu'),
      "The web pool's machines offer no browsers: its GPU and GPU + video decode + HEVC browsers need GPU, video decode and HEVC, which its machines lack",
    )
    // A GPU machine with no video decode, against a video decode request.
    const video = browserPools({ gpu: 1, videoDecode: 1 })
    video.pools.recordProbe('fp-web', probe('ok', { gpu: true }))
    assert.equal(
      video.pools.ruledOut(web(video), 'videoDecode'),
      "The web pool's machines offer GPU only (no video decode)",
    )
    // A more capable supported set serves a less capable request.
    assert.equal(video.pools.ruledOut(web(video), 'generic'), undefined)
    assert.equal(video.pools.ruledOut(web(video), 'gpu'), undefined)
    // No browser found.
    u.pools.recordProbe(
      'fp-web',
      probe('noBrowser', {}, '2026-12-13T01:00:00.000Z'),
    )
    for (const set of ['generic', 'gpu'] as const)
      assert.equal(
        u.pools.ruledOut(web(u), set),
        "The web pool's machines found no browser",
      )
    // A build pool is never ruled out.
    assert.equal(u.pools.ruledOut(u.pools.pool('linux')!, 'generic'), undefined)
  })

  it('never writes an empty feature list in a reason or a warning, for any counts and record', () => {
    const records: Array<BrowserSet[] | undefined> = [
      undefined,
      [],
      ['generic'],
      ['generic', 'gpu'],
      ['generic', 'gpu', 'videoDecode'],
      [...BROWSER_SETS],
    ]
    for (let mask = 1; mask < 16; mask++) {
      const counts = { ...ALL_ZERO }
      BROWSER_SETS.forEach((set, i) => {
        if ((mask & (1 << i)) !== 0) counts[set] = 1
      })
      for (const supported of records) {
        const texts = [
          ...BROWSER_SETS.map((set) =>
            probeRuledOut('p', counts, supported, set),
          ),
          ...probeWarnings('p', counts, supported),
        ].filter((text): text is string => text != null)
        for (const text of texts) {
          assert(!text.includes('(no )'), text)
          assert(!text.includes('need ,'), text)
          assert(!/need {2}|its {2}/.test(text), text)
        }
      }
    }
  })

  it('warns of each asked set the record does not support, and of none otherwise', () => {
    const u = browserPools({ generic: 2, gpu: 1, hevc: 1 })
    assert.deepEqual(u.pools.saveWarnings(web(u)), [])
    u.pools.recordProbe('fp-web', probe('ok'))
    assert.deepEqual(u.pools.saveWarnings(web(u)), [
      'The web pool’s machines last offered Generic only (no GPU), so its GPU browsers will not be offered',
      'The web pool’s machines last offered Generic only (no GPU, video decode and HEVC), so its GPU + video decode + HEVC browsers will not be offered',
    ])
    u.pools.recordProbe(
      'fp-web',
      probe('noBrowser', {}, '2026-12-13T01:00:00.000Z'),
    )
    assert.deepEqual(u.pools.saveWarnings(web(u)), [
      'The web pool’s machines last found no browser, so its Generic browsers will not be offered',
      'The web pool’s machines last found no browser, so its GPU browsers will not be offered',
      'The web pool’s machines last found no browser, so its GPU + video decode + HEVC browsers will not be offered',
    ])
    const all = browserPools({ generic: 1, hevc: 1 })
    all.pools.recordProbe(
      'fp-web',
      probe('ok', { gpu: true, videoDecode: true, hevc: true }),
    )
    assert.deepEqual(all.pools.saveWarnings(web(all)), [])
    assert.deepEqual(u.pools.saveWarnings(u.pools.pool('linux')!), [])
  })

  it('lists each browser pool’s current record, and none for a build pool or a stale record', () => {
    const u = browserPools()
    machine(u, 'linux', 'fp-linux', { browsers: 0 })
    const listed = (): Json =>
      Object.fromEntries(
        u.pools.listing().map((pool) => [pool.name, pool.browserProbe]),
      )
    assert.deepEqual(listed(), { web: undefined, linux: undefined })
    u.pools.recordProbe('fp-web', probe('ok', { gpu: true }))
    // A record under a build pool's name, as one turned back would leave.
    u.master.db
      .prepare(
        "INSERT INTO pool_browser_probes(pool,image,size,supported,browser,at) VALUES('linux','ubuntu-24-04-x64','s-1vcpu-1gb','[\"generic\"]',NULL,1)",
      )
      .run()
    const answer = listed()
    assert.deepEqual(answer, {
      web: {
        supported: ['generic', 'gpu'],
        browser: 'Chrome/131.0.6778.86',
        at: Date.parse(CHECKED),
      },
      linux: undefined,
    })
    assert.deepEqual(asPools(u.pools.listing())[0]!.browserProbe, answer.web)
    // Another image: the record is stale and no longer listed.
    u.setting.pools = u.setting.pools.map((pool) =>
      pool.name === 'web' ? { ...pool, image: 'debian-12-x64' } : pool,
    )
    assert.equal(listed().web, undefined)
    // A malformed stored list reads as no set, not a crash.
    u.master.db
      .prepare(
        "UPDATE pool_browser_probes SET supported='not json', image='debian-12-x64' WHERE pool='web'",
      )
      .run()
    assert.deepEqual(listed().web.supported, [])
  })
})

describe('Browser pools: demand', () => {
  const ALL_ZERO = { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 }
  /** A browser pool on a VM host (no budget), with its counts and room. */
  const pool = (
    name: string,
    browsers: Partial<Record<BrowserSet, number>>,
    extra: Partial<UnitPool> = {},
  ): UnitPool => ({
    name,
    type: 'browsers',
    provider: 'proxmox',
    maxNodes: 4,
    browsers: { ...ALL_ZERO, ...browsers },
    ...extra,
  })
  /** A browser pool machine row of a pool, in a state, with its node, made `age` ms ago (now). */
  const machine = (
    u: UnitPools,
    name: string,
    state: string,
    fingerprint: string | null = null,
    age = 0,
  ): void => {
    u.master.db
      .prepare(
        "INSERT INTO cloud_machines(pool,state,size,image,created_at,fingerprint,browsers) VALUES(?,?,'s-1vcpu-1gb',?,?,?,1)",
      )
      .run(
        name,
        state,
        u.pools.pool(name)!.image,
        u.master.now() - age,
        fingerprint,
      )
  }
  const none = (): boolean => false
  /** `waiting` leases of a set, all allowed a paid start unless `paid` says how many. */
  const asking = (
    set: BrowserSet,
    waiting: number,
    paid = waiting,
  ): Partial<Record<BrowserSet, { waiting: number; paidWaiting: number }>> => ({
    [set]: { waiting, paidWaiting: paid },
  })

  it('starts nothing for no waiter', () => {
    const u = unitPools([pool('web', { generic: 2 })])
    assert.deepEqual(u.pools.browserDemand({}, none), {})
    assert.deepEqual(
      u.pools.browserDemand({ generic: { waiting: 0, paidWaiting: 0 } }, none),
      {},
    )
    assert.deepEqual(u.created, [])
  })

  it('starts enough machines for the waiters at the per-machine count, and counts those coming once', () => {
    // 4 waiting on generic: 2 start 2.
    const four = unitPools([pool('web', { generic: 2 })])
    assert.deepEqual(four.pools.browserDemand(asking('generic', 4), none), {
      generic: { pool: 'web', reason: 'Starting 2 web machines' },
    })
    assert.deepEqual(four.created, ['web', 'web'])
    // 5 waiting on gpu: 4 start 2; a sixth, with those 2 coming, starts none.
    const five = unitPools([pool('web', { gpu: 4 })])
    five.pools.browserDemand(asking('gpu', 5), none)
    assert.deepEqual(five.created, ['web', 'web'])
    machine(five, 'web', 'creating')
    machine(five, 'web', 'pairing')
    assert.deepEqual(five.pools.browserDemand(asking('gpu', 6), none), {
      gpu: { pool: 'web', reason: 'Waiting for a web machine to start' },
    })
    assert.deepEqual(five.created, ['web', 'web'])
    // One machine reads in the singular.
    const one = unitPools([pool('web', { generic: 2 })])
    assert.deepEqual(one.pools.browserDemand(asking('generic', 1), none), {
      generic: { pool: 'web', reason: 'Starting 1 web machine' },
    })
  })

  it('counts a ready machine as coming until the view lists its browsers', () => {
    const u = unitPools([pool('web', { generic: 2 })])
    machine(u, 'web', 'ready', 'fp-web-1')
    // A retiring or destroyed one never comes.
    machine(u, 'web', 'retiring', 'fp-web-2')
    machine(u, 'web', 'destroyed', 'fp-web-3')
    assert.deepEqual(u.pools.browserDemand(asking('generic', 2), none), {
      generic: { pool: 'web', reason: 'Waiting for a web machine to start' },
    })
    assert.deepEqual(u.created, [])
    // Listed, its browsers are the view's: free ones were tried, leased
    // ones serve no one, so a machine starts.
    const listed = (fingerprint: string): boolean => fingerprint === 'fp-web-1'
    assert.deepEqual(u.pools.browserDemand(asking('generic', 2), listed), {
      generic: { pool: 'web', reason: 'Starting 1 web machine' },
    })
    assert.deepEqual(u.created, ['web'])
  })

  it('does not count a ready machine its retire has claimed as coming: it starts one beside it, or says the pool is at its limit', () => {
    /** A ready, unlisted machine claimed by its retire, as a drain holds it. */
    const draining = (u: UnitPools, fingerprint: string): void => {
      machine(u, 'web', 'ready', fingerprint)
      const { id } = u.master.db
        .prepare('SELECT id FROM cloud_machines WHERE fingerprint=?')
        .get(fingerprint) as { id: number }
      ;(u.pools as unknown as { retiring: Set<number> }).retiring.add(id)
    }
    // Its drain pushed 0, so the view lists none of its browsers, yet none
    // is coming: a lease starts a machine beside it.
    const room = unitPools([pool('web', { generic: 2 }, { maxNodes: 2 })])
    draining(room, 'fp-web-1')
    assert.deepEqual(room.pools.browserDemand(asking('generic', 1), none), {
      generic: { pool: 'web', reason: 'Starting 1 web machine' },
    })
    assert.deepEqual(room.created, ['web'])
    // It is still live until it retires: at the limit, the waiter reads so.
    const full = unitPools([pool('web', { generic: 2 }, { maxNodes: 1 })])
    draining(full, 'fp-web-1')
    assert.deepEqual(full.pools.browserDemand(asking('generic', 1), none), {
      generic: {
        pool: 'web',
        reason: 'The web pool is at its 1-machine limit',
      },
    })
    assert.deepEqual(full.created, [])
  })

  it('does not count a machine in its last 10 minutes as coming: an idle one 8 minutes from its end starts a machine for its waiter', () => {
    // maxHoursPerNode 4: made 3 h 52 min ago, 8 minutes are left. It is
    // pushed no browser, so the view lists none, yet none is coming.
    const u = unitPools([pool('web', { generic: 2 }, { maxNodes: 2 })])
    machine(u, 'web', 'ready', 'fp-web-1', 4 * 3_600_000 - 8 * 60_000)
    assert.deepEqual(u.pools.browserDemand(asking('generic', 1), none), {
      generic: { pool: 'web', reason: 'Starting 1 web machine' },
    })
    assert.deepEqual(u.created, ['web'])
    // Eleven minutes from its end it still offers browsers, and is coming.
    const early = unitPools([pool('web', { generic: 2 }, { maxNodes: 2 })])
    machine(early, 'web', 'ready', 'fp-web-1', 4 * 3_600_000 - 11 * 60_000)
    assert.deepEqual(early.pools.browserDemand(asking('generic', 1), none), {
      generic: { pool: 'web', reason: 'Waiting for a web machine to start' },
    })
    assert.deepEqual(early.created, [])
  })

  it('overflows past a pool at its maxNodes to the next, with the limit reason when nothing takes the rest', () => {
    const u = unitPools([
      pool('small', { generic: 1 }, { maxNodes: 2 }),
      pool('big', { generic: 1 }, { maxNodes: 4 }),
    ])
    // The small pool's one live machine leaves room for one more.
    machine(u, 'small', 'ready', 'fp-small-1')
    assert.deepEqual(
      u.pools.browserDemand(asking('generic', 5), (fingerprint) =>
        fingerprint.startsWith('fp-'),
      ),
      { generic: { pool: 'big', reason: 'Starting 4 big machines' } },
    )
    assert.deepEqual(u.created, ['small', 'big', 'big', 'big', 'big'])
    // Every pool full: the first limit holds the rest back.
    const full = unitPools([
      pool('small', { generic: 1 }, { maxNodes: 1 }),
      pool('big', { generic: 1 }, { maxNodes: 1 }),
    ])
    assert.deepEqual(full.pools.browserDemand(asking('generic', 3), none), {
      generic: {
        pool: 'small',
        reason: 'The small pool is at its 1-machine limit',
      },
    })
    assert.deepEqual(full.created, ['small', 'big'])
  })

  it('walks the most capable set first: a more capable pool serves a less capable set, and each starting browser is counted once', () => {
    // hevc: 1 serves gpu waiters.
    const hevc = unitPools([pool('hevc', { hevc: 1 })])
    assert.deepEqual(hevc.pools.browserDemand(asking('gpu', 2), none), {
      gpu: { pool: 'hevc', reason: 'Starting 2 hevc machines' },
    })
    assert.deepEqual(hevc.created, ['hevc', 'hevc'])
    // gpu: 2 with 2 gpu and 2 generic waiters: gpu starts one and counts
    // on both its browsers, so generic sees none coming and starts one.
    const mixed = unitPools([pool('web', { gpu: 2 })])
    assert.deepEqual(
      mixed.pools.browserDemand(
        {
          generic: { waiting: 2, paidWaiting: 2 },
          gpu: { waiting: 2, paidWaiting: 2 },
        },
        none,
      ),
      {
        gpu: { pool: 'web', reason: 'Starting 1 web machine' },
        generic: { pool: 'web', reason: 'Starting 2 web machines' },
      },
    )
    assert.deepEqual(mixed.created, ['web', 'web'])
    // A machine started for gpu has a spare generic browser: one generic
    // waiter counts on it.
    const spare = unitPools([pool('web', { generic: 1, gpu: 1 })])
    assert.deepEqual(
      spare.pools.browserDemand(
        {
          generic: { waiting: 1, paidWaiting: 1 },
          gpu: { waiting: 1, paidWaiting: 1 },
        },
        none,
      ),
      {
        gpu: { pool: 'web', reason: 'Starting 1 web machine' },
        generic: { pool: 'web', reason: 'Starting 1 web machine' },
      },
    )
    assert.deepEqual(spare.created, ['web'])
    // A pool whose counts do not offer the set is not asked.
    const generic = unitPools([pool('web', { generic: 2 })])
    assert.deepEqual(generic.pools.browserDemand(asking('gpu', 1), none), {})
    assert.deepEqual(generic.created, [])
  })

  it('takes the effective counts: a pool its probe rules out starts nothing, with the record’s reason, and the next pool serves', () => {
    const probe = (gpu: boolean): BrowserProbe => ({
      state: 'ok',
      source: 'chromium',
      browser: 'Chrome/131.0.6778.86',
      gpu,
      videoDecode: false,
      hevc: false,
      checkedAt: '2026-12-13T00:05:00.000Z',
    })
    const u = unitPools([pool('tart-gpu', { gpu: 1 })])
    machine(u, 'tart-gpu', 'ready', 'fp-tart-1')
    u.pools.recordProbe('fp-tart-1', probe(false))
    assert.deepEqual(
      u.pools.browserDemand(asking('generic', 1), () => true),
      {
        generic: {
          pool: 'tart-gpu',
          reason:
            "The tart-gpu pool's machines offer no browsers: its GPU browsers need GPU, which its machines lack",
        },
      },
    )
    assert.deepEqual(u.created, [])
    // A second pool with no record yet is tried.
    const two = unitPools([
      pool('tart-gpu', { gpu: 1 }),
      pool('pve-gpu', { gpu: 1 }),
    ])
    machine(two, 'tart-gpu', 'ready', 'fp-tart-1')
    two.pools.recordProbe('fp-tart-1', probe(false))
    assert.deepEqual(
      two.pools.browserDemand(asking('gpu', 1), () => true),
      {
        gpu: { pool: 'pve-gpu', reason: 'Starting 1 pve-gpu machine' },
      },
    )
    assert.deepEqual(two.created, ['pve-gpu'])
  })

  it('answers the gate’s reason: backoff, a spent budget, an offline host, an unreconciled host and a pending installer', () => {
    const backoff = unitPools([pool('web', { generic: 1 })])
    backoff.backOff('web', 'The provider refused: out of capacity')
    assert.deepEqual(backoff.pools.browserDemand(asking('generic', 1), none), {
      generic: { pool: 'web', reason: 'The provider refused: out of capacity' },
    })
    const budget = unitPools(
      [pool('do-web', { generic: 1 }, { provider: 'digitalocean' })],
      { monthlyBudget: 0 },
    )
    assert.deepEqual(budget.pools.browserDemand(asking('generic', 1), none), {
      generic: {
        pool: 'do-web',
        reason:
          'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
      },
    })
    const offline = unitPools([pool('web', { generic: 1 })])
    offline.offline.add('web-host')
    assert.deepEqual(offline.pools.browserDemand(asking('generic', 1), none), {
      generic: {
        pool: 'web',
        reason: "The web pool's VM host web-host is offline",
      },
    })
    const unreconciled = unitPools([pool('web', { generic: 1 })])
    unreconciled.unreconcile('host:web-host')
    assert.deepEqual(
      unreconciled.pools.browserDemand(asking('generic', 1), none),
      {
        generic: {
          pool: 'web',
          reason: "Waiting to reconcile the web pool's VM host web-host",
        },
      },
    )
    const installer = unitPools([pool('web', { generic: 1 })])
    installer.release({ reason: 'Checking the 2.8.0 release', pending: true })
    assert.deepEqual(
      installer.pools.browserDemand(asking('generic', 1), none),
      {
        generic: { pool: 'web', reason: 'Checking the 2.8.0 release' },
      },
    )
    for (const u of [backoff, budget, offline, unreconciled, installer])
      assert.deepEqual(u.created, [])
  })

  it('starts a paid machine only for the paid waiters left; the others wait on a VM host pool or are told why', () => {
    const paid = unitPools([
      pool('do-web', { generic: 1 }, { provider: 'digitalocean' }),
    ])
    assert.deepEqual(paid.pools.browserDemand(asking('generic', 3, 1), none), {
      generic: {
        pool: 'do-web',
        reason:
          'Starting a do-web machine needs the testDevices.cloud permission',
      },
    })
    assert.deepEqual(paid.created, ['do-web'])
    // None paid: nothing starts.
    const unpaid = unitPools([
      pool('do-web', { generic: 1 }, { provider: 'digitalocean' }),
    ])
    assert.deepEqual(
      unpaid.pools.browserDemand(asking('generic', 2, 0), none),
      {
        generic: {
          pool: 'do-web',
          reason:
            'Starting a do-web machine needs the testDevices.cloud permission',
        },
      },
    )
    assert.deepEqual(unpaid.created, [])
    // A VM host pool after it takes every waiter.
    const both = unitPools([
      pool('do-web', { generic: 1 }, { provider: 'digitalocean' }),
      pool('pve-web', { generic: 2 }),
    ])
    assert.deepEqual(both.pools.browserDemand(asking('generic', 3, 1), none), {
      generic: { pool: 'pve-web', reason: 'Starting 1 pve-web machine' },
    })
    assert.deepEqual(both.created, ['do-web', 'pve-web'])
  })

  it('poolGate holds the checks demandPool made before its start, and demandPool answers as before', () => {
    const u = unitPools([{ name: 'linux', type: 'linux', provider: 'proxmox' }])
    const linux = u.pools.pool('linux')!
    assert.equal(u.pools.poolGate(linux), undefined)
    u.offline.add('linux-host')
    assert.deepEqual(u.pools.poolGate(linux), {
      reason: "The linux pool's VM host linux-host is offline",
      serving: false,
    })
    assert.deepEqual(u.pools.demand({ type: 'linux' }), {
      pool: 'linux',
      reason: "The linux pool's VM host linux-host is offline",
      serving: false,
      skipped: [],
    })
  })
})

describe('Browser pools: retire', () => {
  const ALL_ZERO = { generic: 0, gpu: 0, videoDecode: 0, hevc: 0 }
  const HOUR = 3_600_000
  /** A browser pool and a build pool on one DigitalOcean account, and a NoMac browser pool. */
  const POOLS = [
    {
      name: 'web',
      type: 'browsers',
      provider: 'digitalocean',
      account: 'do',
      region: 'nyc3',
      size: 's-1vcpu-1gb',
      image: 'ubuntu-24-04-x64',
      labels: [],
      maxNodes: 2,
      slots: 1,
      ttlMinutes: 10,
      maxHoursPerNode: 4,
      browsers: { ...ALL_ZERO, generic: 2 },
    },
    {
      name: 'linux',
      type: 'linux-cloud',
      provider: 'digitalocean',
      account: 'do',
      region: 'nyc3',
      size: 's-1vcpu-1gb',
      image: 'ubuntu-24-04-x64',
      labels: [],
      maxNodes: 2,
      slots: 1,
      ttlMinutes: 10,
      maxHoursPerNode: 4,
    },
    {
      name: 'mac',
      type: 'browsers',
      provider: 'nomac',
      account: 'do',
      region: '',
      size: 'm4',
      image: 'macos',
      labels: [],
      maxNodes: 1,
      slots: 1,
      ttlMinutes: 10,
      maxHoursPerNode: 24,
      browsers: { ...ALL_ZERO, generic: 1 },
    },
  ]
  const rig = (): {
    pools: Pools
    setting: CloudSetting
    clock: { now: number }
    busy: Set<string>
    /** The nodes with no open link. */
    unlinked: Set<string>
    drains: string[]
    answer: { value: DrainAnswer | Error }
    destroyed: string[]
    logs: string[]
    machine: (
      pool: string,
      extra?: { browsers?: 0 | 1; readyAgo?: number; createdAgo?: number },
    ) => { id: number; fingerprint: string }
    state: (id: number) => string | undefined
    lastUsed: (id: number) => number | null
    options: PoolsOptions
    master: MasterDatabase
  } => {
    const clock = { now: Date.UTC(2026, 11, 19) }
    const master = new MasterDatabase(
      new DatabaseSync(':memory:'),
      () => clock.now,
    )
    const setting = {
      monthlyBudget: 100,
      pools: structuredClone(POOLS),
    } as unknown as CloudSetting
    const busy = new Set<string>()
    const unlinked = new Set<string>()
    const drains: string[] = []
    const answer: { value: DrainAnswer | Error } = { value: 'withdrawn' }
    const destroyed: string[] = []
    const logs: string[] = []
    const provider = {
      powerOff: async () => await Promise.resolve(),
      snapshot: async (id: string) =>
        await Promise.resolve({ id: `snap-${id}`, sizeGb: 1 }),
      deleteSnapshot: async () => await Promise.resolve(),
      destroy: async (id: string) => {
        await Promise.resolve()
        destroyed.push(id)
      },
      priceHourly: async () => await Promise.resolve(0),
    } as unknown as CloudProvider
    const options = {
      master,
      masterId: 'abc',
      registry: {
        link: (fingerprint: string) =>
          unlinked.has(fingerprint)
            ? undefined
            : {
                request: async (): Promise<unknown> =>
                  await Promise.resolve({ removed: [], remaining: [] }),
              },
        get: (fingerprint: string) => ({ meshName: `hub-${fingerprint}` }),
        remove: () => undefined,
      },
      setting: () => setting,
      accountKey: (account: string) => `token-${account}`,
      provider: () => provider,
      busy: (fingerprint: string) => busy.has(fingerprint),
      drain: async (fingerprint: string): Promise<DrainAnswer> => {
        drains.push(fingerprint)
        await Promise.resolve()
        if (answer.value instanceof Error) throw answer.value
        return answer.value
      },
      browsers: (fingerprint: string) =>
        fingerprint.startsWith('fp-web')
          ? {
              offered: { ...ALL_ZERO, generic: 2 },
              leased: { ...ALL_ZERO, generic: 1 },
            }
          : undefined,
      log: (line: string) => logs.push(line),
    } as unknown as PoolsOptions
    const pools = new Pools(options)
    let count = 0
    const machine = (
      pool: string,
      extra: { browsers?: 0 | 1; readyAgo?: number; createdAgo?: number } = {},
    ): { id: number; fingerprint: string } => {
      count++
      const fingerprint = `fp-${pool}-${count}`
      const browsers = extra.browsers ?? (pool === 'linux' ? 0 : 1)
      const created = clock.now - (extra.createdAgo ?? extra.readyAgo ?? 0)
      const id = Number(
        master.db
          .prepare(
            "INSERT INTO cloud_machines(pool,account,provider_id,fingerprint,size,state,image,created_at,ready_at,last_used,browsers) VALUES(?,'do',?,?,'s-1vcpu-1gb','ready','ubuntu-24-04-x64',?,?,?,?)",
          )
          .run(
            pool,
            `vm-${pool}-${count}`,
            fingerprint,
            created,
            clock.now - (extra.readyAgo ?? 0),
            clock.now,
            browsers,
          ).lastInsertRowid,
      )
      return { id, fingerprint }
    }
    const row = (id: number): { state: string; last_used: number | null } =>
      master.db
        .prepare('SELECT state,last_used FROM cloud_machines WHERE id=?')
        .get(id) as { state: string; last_used: number | null }
    return {
      pools,
      setting,
      clock,
      busy,
      unlinked,
      drains,
      answer,
      destroyed,
      logs,
      machine,
      state: (id) => row(id)?.state,
      lastUsed: (id) => row(id)?.last_used ?? null,
      options,
      master,
    }
  }

  it('drains an idle browser machine before it retires: the drain line, then the retire, then destroyed', async () => {
    const r = rig()
    const web = r.machine('web')
    const build = r.machine('linux')
    r.clock.now += 11 * 60_000
    await r.pools.tick()
    // Only the browser machine is drained; the build machine retires as before.
    assert.deepEqual(r.drains, [web.fingerprint])
    assert.deepEqual(r.destroyed.sort(), ['vm-linux-2', 'vm-web-1'])
    assert.equal(r.state(web.id), 'destroyed')
    assert.equal(r.state(build.id), 'destroyed')
    const draining = r.logs.indexOf(
      `Draining web machine ${web.id}: its browsers are withdrawn`,
    )
    const retiring = r.logs.indexOf(
      `Retiring web machine ${web.id}: Idle for 10 minutes`,
    )
    assert(draining >= 0 && retiring > draining, r.logs.join('\n'))
  })

  it('starts the drains of N retiring browser machines off the pass, all at once, so the pass waits on none of them', async () => {
    const r = rig()
    const webs = [r.machine('web'), r.machine('web'), r.machine('web')]
    const build = r.machine('linux')
    r.clock.now += 11 * 60_000
    // Each drain holds until the test lets it answer, as a real one waits
    // 2 s past the engine's config cache.
    const held: Array<() => void> = []
    ;(r.options as { drain: PoolsOptions['drain'] }).drain = async (
      fingerprint,
    ): Promise<DrainAnswer> => {
      r.drains.push(fingerprint)
      await new Promise<void>((resolve) => held.push(resolve))
      return 'withdrawn'
    }
    let passes = 0
    ;(r.options as { afterPass?: () => void }).afterPass = (): void => {
      passes++
    }
    // A pass that waited on a held drain would never end: give up after 1 s.
    const passed = async (count: number): Promise<void> => {
      const deadline = Date.now() + 1000
      while (passes < count) {
        if (Date.now() > deadline) {
          for (const release of held) release()
          assert.fail(`pass ${count} waited on the drains`)
        }
        await new Promise((resolve) => setImmediate(resolve))
      }
    }
    const first = r.pools.tick()
    await passed(1)
    // The pass is over with every drain started and none answered.
    assert.deepEqual(
      [...r.drains].sort(),
      webs.map((web) => web.fingerprint).sort(),
    )
    assert.equal(held.length, webs.length)
    for (const web of webs) assert.equal(r.state(web.id), 'ready')
    // The build machine retired in the pass itself.
    assert.equal(r.state(build.id), 'destroyed')
    // A pass while the drain lane runs starts no second drain.
    const second = r.pools.tick()
    await passed(2)
    assert.equal(r.drains.length, webs.length)
    for (const release of held) release()
    await Promise.all([first, second])
    for (const web of webs) assert.equal(r.state(web.id), 'destroyed')
    assert.deepEqual(
      r.destroyed.filter((id) => id.startsWith('vm-web')).sort(),
      webs.map((_, index) => `vm-web-${index + 1}`),
    )
  })

  it("logs what each retire's scrub removed, by full path, and nothing when it removed nothing", async () => {
    const r = rig()
    const web = r.machine('web')
    const build = r.machine('linux')
    const paths = [
      '/var/lib/mason/.mason/identity.key',
      '/tmp/mason-browsers-e4marker',
    ]
    const registry = r.options.registry as unknown as {
      link: (fingerprint: string) => unknown
    }
    const link = registry.link
    registry.link = (fingerprint): unknown =>
      fingerprint === web.fingerprint
        ? {
            request: async (): Promise<unknown> =>
              await Promise.resolve({ removed: paths, remaining: [] }),
          }
        : link(fingerprint)
    r.clock.now += 11 * 60_000
    await r.pools.tick()
    assert(
      r.logs.includes(`Machine ${web.id} scrub removed ${paths.join(', ')}`),
      r.logs.join('\n'),
    )
    assert(r.logs.includes(`Machine ${build.id} scrub removed nothing`))
    assert.equal(r.state(web.id), 'destroyed')
  })

  it('a machine with no link drains at once with the no-link line and retires', async () => {
    const r = rig()
    const web = r.machine('web')
    r.answer.value = 'noLink'
    await r.pools.retire(r.pools.machines()[0]!, 'Idle for 10 minutes')
    assert(
      r.logs.includes(
        `Draining web machine ${web.id}: it has no link, so it has no lease to wait for`,
      ),
    )
    assert.equal(r.state(web.id), 'destroyed')
  })

  it('puts the retire off when the drain push is not applied, the leases cannot be read or the drain throws, and cancels it when a lease landed; the row stays ready', async () => {
    const r = rig()
    const web = r.machine('web')
    const cases: Array<[DrainAnswer | Error, string]> = [
      ['unapplied', 'put off: its drain push was not applied'],
      ['unread', 'put off: its leases could not be read'],
      [
        new Error('the engine is gone'),
        'put off: its leases could not be read',
      ],
      ['leased', 'cancelled: a lease landed while it drained'],
    ]
    for (const [answer, line] of cases) {
      r.answer.value = answer
      await r.pools.retire(r.pools.machines()[0]!, 'Idle for 10 minutes')
      assert(
        r.logs.includes(`Retire of web machine ${web.id} ${line}`),
        r.logs.join('\n'),
      )
      assert.equal(r.state(web.id), 'ready')
    }
    assert.deepEqual(r.destroyed, [])
    assert(!r.logs.some((line) => line.startsWith('Retiring web')))
    // The next pass tries again, and goes on once the drain does.
    r.clock.now += 11 * 60_000
    r.answer.value = 'withdrawn'
    await r.pools.tick()
    assert.equal(r.state(web.id), 'destroyed')
  })

  it('leaves a machine that left ready while it drained as it is', async () => {
    const r = rig()
    const web = r.machine('web')
    const drain = r.options.drain!
    ;(r.options as { drain: PoolsOptions['drain'] }).drain = async (
      fingerprint,
    ): Promise<DrainAnswer> => {
      const answer = await drain(fingerprint)
      // A second retire of the same machine meanwhile does nothing.
      await r.pools.retire(r.pools.machines()[0]!, 'again')
      r.master.db
        .prepare("UPDATE cloud_machines SET state='retiring' WHERE id=?")
        .run(web.id)
      return answer
    }
    await r.pools.retire(r.pools.machines()[0]!, 'Idle for 10 minutes')
    assert.deepEqual(r.drains, [web.fingerprint])
    assert.deepEqual(r.destroyed, [])
    assert(!r.logs.some((line) => line.startsWith('Retiring web')))
  })

  it('retires a busy browser machine at its hard limit, whatever its drain answers, and still skips a busy build machine', async () => {
    for (const [answer, line] of [
      ['unapplied', 'its drain push was not applied'],
      ['leased', 'a lease landed while it drained'],
      ['unread', 'its leases could not be read'],
    ] as Array<[DrainAnswer, string]>) {
      const r = rig()
      const web = r.machine('web', { readyAgo: 4 * HOUR })
      const build = r.machine('linux', { readyAgo: 5 * HOUR })
      const young = r.machine('web', { readyAgo: 3 * HOUR })
      for (const one of [web, build, young]) r.busy.add(one.fingerprint)
      r.answer.value = answer
      await r.pools.tick()
      assert(
        r.logs.includes(
          `Retire of web machine ${web.id} goes on at its 4-hour limit: ${line}`,
        ),
        r.logs.join('\n'),
      )
      assert(r.logs.includes(`Retiring web machine ${web.id}: Up for 4 hours`))
      assert.equal(r.state(web.id), 'destroyed')
      // A busy build machine past its hours, and a younger browser machine, stay.
      assert.equal(r.state(build.id), 'ready')
      assert.equal(r.state(young.id), 'ready')
      assert.equal(r.lastUsed(build.id), r.clock.now)
      assert.deepEqual(r.drains, [web.fingerprint])
    }
  })

  it('retires a VM host lane’s browser machine at its hard limit while busy, and skips a busy one before it', async () => {
    const r = rig()
    const web = r.machine('web', { readyAgo: 4 * HOUR })
    r.busy.add(web.fingerprint)
    const inner = r.pools as unknown as {
      retireIfDue: (id: number) => Promise<void>
    }
    const early = r.machine('web', { readyAgo: HOUR })
    r.busy.add(early.fingerprint)
    await inner.retireIfDue(early.id)
    assert.equal(r.state(early.id), 'ready')
    await inner.retireIfDue(web.id)
    assert.equal(r.state(web.id), 'destroyed')
    assert(r.logs.includes(`Retiring web machine ${web.id}: Up for 4 hours`))
  })

  it('ends a browser machine’s life at ready_at plus its hours, a NoMac one at created_at plus its session, and none for a build machine or a gone pool', () => {
    const r = rig()
    const web = r.machine('web', { readyAgo: HOUR, createdAgo: HOUR + 300_000 })
    const mac = r.machine('mac', {
      readyAgo: HOUR,
      createdAgo: HOUR + 600_000,
    })
    const build = r.machine('linux')
    assert.equal(r.pools.endOf(web.fingerprint), r.clock.now - HOUR + 4 * HOUR)
    // NoMac's session is at most 8 hours, from its creation.
    assert.equal(
      r.pools.endOf(mac.fingerprint),
      r.clock.now - HOUR - 600_000 + 8 * HOUR,
    )
    assert.equal(r.pools.endOf(build.fingerprint), undefined)
    assert.equal(r.pools.endOf('fp-nobody'), undefined)
    r.setting.pools = r.setting.pools.filter((pool) => pool.name !== 'web')
    assert.equal(r.pools.endOf(web.fingerprint), undefined)
  })

  it('retires a busy NoMac browser machine at its session’s end, before its pool’s 24 hours', async () => {
    const r = rig()
    const mac = r.machine('mac', {
      readyAgo: 8 * HOUR - 600_000,
      createdAgo: 8 * HOUR,
    })
    r.busy.add(mac.fingerprint)
    await r.pools.tick()
    assert(r.logs.includes(`Retiring mac machine ${mac.id}: Up for 8 hours`))
    assert.equal(r.state(mac.id), 'destroyed')
  })

  it('lists offered and leased browsers for a ready browser machine only', () => {
    const r = rig()
    r.machine('web')
    r.machine('linux')
    const listing = r.pools.listing()
    const web = listing.find((pool) => pool.name === 'web')!
    const linux = listing.find((pool) => pool.name === 'linux')!
    assert.deepEqual(web.machines[0]!.browsers, {
      offered: { ...ALL_ZERO, generic: 2 },
      leased: { ...ALL_ZERO, generic: 1 },
    })
    assert.equal('browsers' in linux.machines[0]!, false)
  })

  it('a node whose link has been closed longer than ttlMinutes is no longer held by unreachable, and retires at its idle time with the no-link drain', async () => {
    const r = rig()
    const web = r.machine('web')
    r.unlinked.add(web.fingerprint)
    // The master engine's reads name the machine's hub unreachable.
    const hub = `hub-${web.fingerprint}`
    let reads = 0
    const engine: BrowserPoolsEngine = {
      status: () => ({ state: 'running' }),
      admin: async (_method, requestPath) => {
        reads++
        await Promise.resolve()
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            [requestPath.startsWith('/v1/devices') ? 'devices' : 'leases']: [],
            unreachable: [{ hub, error: 'dial failed' }],
          }),
        }
      },
      meshEvents: (_onEvent, onOpen) => {
        onOpen?.()
        return () => {}
      },
    }
    const pushes: string[] = []
    const bp = new BrowserPools({
      pools: r.pools,
      registry: r.options.registry,
      nodeDevices: {
        schedulePush: (fingerprint): number => pushes.push(fingerprint),
        pushApplied: async (): Promise<boolean> => await Promise.resolve(true),
      },
      now: (): number => r.clock.now,
      log: (line): number => r.logs.push(line),
    })
    ;(r.options as { busy: PoolsOptions['busy'] }).busy = (
      fingerprint,
    ): boolean => bp.holds(fingerprint)
    ;(r.options as { drain: PoolsOptions['drain'] }).drain = async (
      fingerprint,
    ): Promise<DrainAnswer> => await bp.drain(fingerprint)
    bp.attach(engine)
    await until(() => bp.view().at != null)
    assert.equal(reads, 2)
    assert(bp.view().unreachable.has(hub))
    // Unreachable, with its link closed only now: it is held, so used now.
    assert.equal(bp.holds(web.fingerprint), true)
    await r.pools.tick()
    assert.equal(r.state(web.id), 'ready')
    const used = r.lastUsed(web.id)
    assert.equal(used, r.clock.now)
    // Its link stays closed past the pool's ttlMinutes: no longer held,
    // and no longer used, so it retires idle ttlMinutes after that.
    r.clock.now += 10 * 60_000 + 1
    assert.equal(bp.holds(web.fingerprint), false)
    await r.pools.tick()
    assert.equal(r.state(web.id), 'destroyed')
    assert(
      r.logs.includes(
        `Draining web machine ${web.id}: it has no link, so it has no lease to wait for`,
      ),
    )
    // holds reads nothing of the engine.
    assert.equal(reads, 2)
    bp.stop()
  })
})
