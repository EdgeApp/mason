import { connect } from 'node:net'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import type {
  MachineSpec,
  ProviderMachine,
} from '../master/cloud/digitalocean.js'
import { readinessCommand } from '../master/machines/bootstrap.js'
import type {
  PlatformCatalog,
  SizeOffer,
} from '../master/machines/providers.js'
import { localOperator } from '../master/roles.js'
import type { MasterOptions } from '../master/runtime.js'
import type { RemoteVmHost } from '../master/vmhosts.js'
import type { ProxmoxFacts, VmHostFacts } from '../shared/api/vmHosts.js'
import { version } from '../version.js'
import { cluster, type Cluster } from './cluster.js'
import { FakeCloud } from './fakeCloud.js'
import { FakeMachine } from './fakeMachine.js'
import { FakeVmHost } from './fakeVmHost.js'

const SIZES: SizeOffer[] = (
  [
    ['s-1vcpu-2gb', 1, 2, 50, 0.01786],
    ['s-4vcpu-8gb', 4, 8, 160, 0.07143],
    ['s-16vcpu-32gb', 16, 32, 400, 0.28571],
  ] as const
).map(([slug, cores, memoryGb, diskGb, priceHourly]) => ({
  slug,
  cores,
  memoryGb,
  diskGb,
  priceHourly,
  cpuClass: 'regular',
}))

/** The DigitalOcean account: a catalog of three sizes, and test machines that answer SSH. */
export class TestCloud extends FakeCloud {
  readonly guests = new Map<string, FakeMachine>()

  constructor(root: string) {
    super(root)
    for (const { slug, cores, memoryGb, diskGb, priceHourly } of SIZES)
      this.sizes.set(slug, { priceHourly, cores, memoryGb, diskGb })
  }

  async platforms(): Promise<PlatformCatalog> {
    return await Promise.resolve({
      skipped: 0,
      offers: [
        {
          os: 'ubuntu',
          version: '24.04',
          arch: 'x64',
          lts: true,
          image: 'ubuntu-24-04-x64',
          region: 'nyc3',
          sizes: SIZES,
          capabilities: { publicIp: true, addressPair: false, snapshot: true },
          reach: 'inbound' as const,
        },
      ],
    })
  }

  /** A test machine is a fake SSH machine; a pool's own boots a worker. */
  async create(spec: MachineSpec): Promise<ProviderMachine> {
    if (!spec.tags.includes('mason-tm')) return await super.create(spec)
    this.created.push(spec)
    const guest = new FakeMachine()
    await guest.start()
    guest.bootstrap(spec.userData)
    // This computer has neither the droplet's `ip` nor its metadata service.
    guest.overrides.set(
      readinessCommand({ os: 'ubuntu', metadataAddress: '127.0.0.1' }),
      'pass',
    )
    this.guests.set(spec.name, guest)
    this.addDroplet(spec.name)
    return {
      id: spec.name,
      name: spec.name,
      status: 'active',
      tags: spec.tags,
      address: '127.0.0.1',
      port: guest.port,
    }
  }

  async close(): Promise<void> {
    for (const guest of this.guests.values()) await guest.close()
    await super.close()
  }
}

/** A Proxmox node with room for one 4 vCPU, 18 GB VM and more. */
export const PVE: ProxmoxFacts = {
  backend: 'proxmox',
  pveVersion: '9.1.1',
  node: 'pve',
  cluster: null,
  arch: 'x64',
  setUp: true,
  storage: 'local-zfs',
  bridge: 'vmbr0',
  storages: [],
  bridges: ['vmbr0'],
  cores: 12,
  freeCores: 12,
  maxCpus: 5,
  memoryGb: 62,
  subscribableGb: 29,
  freeMemoryGb: 29,
  keptGb: 13,
  zfsCacheGb: 0,
  diskGb: 900,
  freeDiskGb: 400,
  vms: [],
  images: [
    {
      id: '9000',
      label: 'Ubuntu 24.04',
      os: 'linux',
      ref: 'mason-ubuntu-2404',
      minDiskGb: 4,
      pulled: true,
    },
  ],
  distros: [],
}

/** A master with a DigitalOcean account `do`, a Proxmox host and a project `tests`, all of them fakes. */
export interface TesterRig {
  c: Cluster
  cloud: TestCloud
  host: FakeVmHost
  /** The Proxmox host's `host:<fingerprint>`. */
  hostAccount: string
  close(): Promise<void>
}

/** Starts the rig under `dir`, its master with `options`; the project's one stage runs on a `linux` node, which its pools make. */
export async function testerRig(
  dir: string,
  options: Pick<MasterOptions, 'now' | 'spaces' | 'testMachines'> = {},
): Promise<TesterRig> {
  const cloud = new TestCloud(dir)
  const host = new FakeVmHost(dir)
  host.kind = 'proxmox'
  host.firstBoot = 'first-boot 0\n'
  host.reported = PVE
  const hostGuest = new FakeMachine()
  await hostGuest.start()
  hostGuest.overrides.set(readinessCommand({ os: 'ubuntu' }), 'pass')
  host.afterCreate = (spec): void => hostGuest.bootstrap(spec.userData!)
  host.tunnel = (): Duplex =>
    connect({ host: '127.0.0.1', port: hostGuest.port })
  const c = await cluster(path.join(dir, 'cluster'), {
    workers: [{ name: 'pve' }],
    masterOptions: {
      ...options,
      cloud: {
        provider: () => cloud,
        // A NoMac account is asked nothing but its price, and never NoMac itself.
        nomac: {
          fetch: async (): Promise<Response> =>
            await Promise.resolve(
              Response.json({
                credits: {
                  spendable_microunits: '10000000',
                  pricing: { offer: { rate_microunits_per_hour: '600000' } },
                },
                sessions: [],
              }),
            ),
        },
        vmHost: () => host as unknown as RemoteVmHost,
        publicAddress: async () => '203.0.113.7',
        github: () => ({ repository: 'EdgeApp/mason', version }),
        releaseAssets: async () => [
          `mason-${version}-linux-x64.tar.gz`,
          'install.sh',
        ],
        tickMs: 200,
        pairTimeoutMs: 20_000,
      },
    },
  })
  const master = c.master.master!
  const hostAccount = `host:${c.fingerprint('pve')}`
  // The node reports a Proxmox host, which the fake stands for.
  Object.assign(host, { fingerprint: c.fingerprint('pve') })
  ;(
    master.vmHosts as unknown as {
      options: { vmHost: (fingerprint: string) => VmHostFacts | undefined }
    }
  ).options.vmHost = (fingerprint): VmHostFacts | undefined =>
    hostAccount === `host:${fingerprint}` ? PVE : undefined
  await master.settings.set(localOperator, 'cloudAccounts', {
    accounts: [
      {
        id: 'do',
        name: 'do',
        provider: 'digitalocean',
        key: 'dop_v1_' + 'a'.repeat(64),
      },
    ],
  })
  const repo = c.repo('fixtures/tests')
  repo.commit({
    'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  m.stage('linux', { on: 'linux', run: work })
}
export async function work(ctx: Stage) {
  return { node: ctx.node.name }
}
`,
  })
  master.saveProject(localOperator, 'tests', {
    repository: repo.url,
    rules: [{ pattern: '*', mode: 'request' }],
  })
  return {
    c,
    cloud,
    host,
    hostAccount,
    close: async (): Promise<void> => {
      await c.close()
      await cloud.close()
      await host.close()
      await hostGuest.close()
    },
  }
}
