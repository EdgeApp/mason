import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import type { HelperContext } from '../../helper/catalog.js'
import {
  proxmoxSnippetRemove,
  proxmoxSnippetWrite,
} from '../../helper/proxmox.js'
import { cluster, type Cluster } from '../../test/cluster.js'
import { FakeProxmox } from '../../test/fakeProxmox.js'
import { ProxmoxApi, ProxmoxHost } from '../../vmhost/proxmox.js'
import { version } from '../../version.js'
import {
  VM_HOSTS_PATH,
  vmHostProxmoxPath,
  vmHostTemplatesPath,
  type ProxmoxFacts,
} from '../../shared/api/vmHosts.js'

// API responses are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const admin = { role: 'admin' as const, label: 'paul' }
const GIB = 1024 ** 3

describe('Proxmox VM host on a master', function () {
  this.timeout(120_000)
  let c: Cluster
  let fake: FakeProxmox
  let dir: string
  let fp: string
  const helperCalls: Array<[string, Record<string, unknown>]> = []
  let made = false

  before(async () => {
    dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'pvepools-'),
    )
    fake = new FakeProxmox()
    await fake.start()
    // espresso2's own VMs, none of them Mason's: 7 vCPUs and 20 GB.
    for (const [vmid, name, cores, memory] of [
      [101, 'refmanager', 2, 8192],
      [102, 'autobot', 1, 4096],
      [103, 'relay', 2, 4096],
      [107, 'edge-internal-tools', 2, 4096],
    ] as const)
      fake.add({ vmid, name, status: 'running', cores, memory, disk: 32 * GIB })
    const vmDir = path.join(dir, 'vmhost')
    const host = new ProxmoxHost({
      dir: vmDir,
      helper: async (op, args): Promise<unknown> => {
        // The helper's own snippet operations, in a directory of the test's.
        const snippets = { paths: { snippets: path.join(dir, 'snippets') } }
        if (op === 'proxmox.snippet.write')
          return proxmoxSnippetWrite(args, snippets as HelperContext)
        if (op === 'proxmox.snippet.remove')
          return proxmoxSnippetRemove(args, snippets as HelperContext)
        return fake.nodeInfo({ user: made, pool: true, snippets: made })
      },
      api: (config): ProxmoxApi =>
        new ProxmoxApi(config, {
          base: fake.base,
          sleep: async (): Promise<void> => undefined,
        }),
      resources: (): { cores: number; memoryMb: number } => ({
        cores: 12,
        memoryMb: 62 * 1024,
      }),
      zfsCacheMb: (): number => 6415,
      arch: 'x64',
      sleep: async (): Promise<void> => undefined,
    })
    const socket = path.join(dir, 'helper.sock')
    writeFileSync(socket, '')
    c = await cluster(path.join(dir, 'cluster'), {
      workers: [
        {
          name: 'espresso2',
          type: 'pve-linux',
          vmHostOnly: true,
          workerOptions: {
            helperSocket: socket,
            vmHost: host,
            // Root's side of Set up Proxmox and Add template, as the helper
            // leaves them on the node.
            helper: async (op, args): Promise<unknown> => {
              helperCalls.push([op, args as Record<string, unknown>])
              const given = args as Record<string, string>
              if (op === 'proxmox.setup') {
                const first = !made
                made = true
                writeFileSync(
                  path.join(given.dir!, 'proxmox-token'),
                  JSON.stringify(
                    fake.config({
                      storage: given.storage,
                      bridge: given.bridge,
                    }),
                  ),
                  { mode: 0o600 },
                )
                return {
                  steps: first ? ['Made the token mason@pve!espresso2'] : [],
                }
              }
              if (op === 'proxmox.template') {
                fake.add({
                  vmid: 9000,
                  name: 'mason-ubuntu-2404',
                  template: true,
                  tags: 'mason',
                  pool: 'mason',
                  disk: 3 * GIB,
                })
                return {
                  steps: ['Made the template mason-ubuntu-2404 (9000)'],
                  vmid: 9000,
                }
              }
              return null
            },
          },
        },
      ],
      masterOptions: {
        cloud: {
          releaseAssets: async () => [
            `mason-${version}-linux-x64.tar.gz`,
            'install.sh',
          ],
          github: () => ({ repository: 'EdgeApp/mason', version }),
          tickMs: 200,
        },
      },
    })
    fp = c.fingerprint('espresso2')
    await c.until(
      () => c.master.master!.vmHosts.facts(fp) != null,
      10_000,
      'espresso2 reports its VM host',
    )
    const repo = c.repo('fixtures/pve')
    repo.commit({
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  m.stage('anywhere', { on: 'pve-linux', run: work })
}
export async function work(ctx: Stage) {
  return { node: ctx.node.name }
}
`,
    })
    c.master.master!.saveProject(admin, 'pve', {
      repository: repo.url,
      rules: [{ pattern: '*', mode: 'request' }],
    })
    const pool = c.repo('fixtures/pvepool')
    pool.commit({
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', {}, () => {})
  m.stage('pool', { on: 'pve-pool', run: work })
}
export async function work(ctx: Stage) {
  return { node: ctx.node.name }
}
`,
    })
    c.master.master!.saveProject(admin, 'pvepool', {
      repository: pool.url,
      rules: [{ pattern: '*', mode: 'request' }],
    })
  })
  after(async () => {
    await c?.close()
    await fake?.stop()
  })

  const facts = async (): Promise<ProxmoxFacts> =>
    (await c.api('GET', VM_HOSTS_PATH)).json[0].facts as ProxmoxFacts
  const run = async (project: string): Promise<string> => {
    const created = await c.api('POST', '/api/v2/runs', {
      project,
      branch: 'master',
    })
    assert.equal(created.status, 202, created.text)
    return created.json.id as string
  }

  it('U5.21 lists a Proxmox node with what its other VMs leave, and sets it up, the second time changing nothing', async () => {
    // espresso2 is labelled setup, as every worker is at first, and with no
    // pool yet a run says why it takes no setup.
    const early = await run('pve')
    await c.until(
      () =>
        (
          (c.master.master!.run(early) as Json).stages as Json[] | undefined
        )?.[0]?.reason ===
        'Every connected node labelled setup only hosts VMs (--vm-host): label another node setup to run setup',
      10_000,
      'the setup stage says why it waits',
    )
    assert.equal(
      (await c.api('POST', `/api/v2/runs/${early}/cancel`, {})).status,
      200,
    )
    const before = await facts()
    assert.deepEqual(
      [
        before.backend,
        before.node,
        before.setUp,
        before.cores,
        before.maxCpus,
        before.storage,
        before.bridges,
      ],
      ['proxmox', 'espresso2', false, 12, 5, null, ['vmbr0']],
    )
    // 62 GB less Proxmox's 4, the ZFS cache's 6.3, Mason's 1 and the other
    // VMs' 20 with QEMU's overhead: 30449 MB, 29 whole GB.
    assert.equal(before.subscribableGb, 29)
    const pool = {
      name: 'pve-linux',
      type: 'pve-pool',
      account: `host:${fp}`,
      image: '9000',
    }
    const unready = await c.api('POST', '/api/v2/cloud/pools', pool)
    assert.equal(unready.status, 400)
    assert.match(
      unready.text,
      /espresso2 is not set up for Mason yet: run Set up Proxmox in Add a pool on espresso2, on the Nodes page, first/,
    )

    assert.equal(
      (
        await c.api('POST', vmHostProxmoxPath('nope'), {
          storage: 'local-zfs',
          bridge: 'vmbr0',
        })
      ).status,
      404,
    )
    const bad = await c.api('POST', vmHostProxmoxPath(fp), {
      storage: 'local zfs',
      bridge: 'vmbr0',
    })
    assert.equal(bad.status, 400, bad.text)
    const first = await c.api('POST', vmHostProxmoxPath(fp), {
      storage: 'local-zfs',
      bridge: 'vmbr0',
    })
    assert.equal(first.status, 200, first.text)
    assert.deepEqual(
      [first.json.ok, first.json.steps, first.json.facts.setUp],
      [true, ['Made the token mason@pve!espresso2'], true],
    )
    const call = helperCalls.find(([op]) => op === 'proxmox.setup')!
    assert.deepEqual(call[1], {
      storage: 'local-zfs',
      bridge: 'vmbr0',
      dir: path.join(dir, 'vmhost'),
    })
    const second = await c.api('POST', vmHostProxmoxPath(fp), {
      storage: 'local-zfs',
      bridge: 'vmbr0',
    })
    assert.deepEqual([second.json.ok, second.json.steps], [true, []])
    assert.equal((await facts()).storage, 'local-zfs')

    const noTemplate = await c.api('POST', '/api/v2/cloud/pools', pool)
    assert.equal(noTemplate.status, 400)
    assert.match(
      noTemplate.text,
      /pool.image: espresso2 has no Mason template 9000/,
    )
    const added = await c.api('POST', vmHostTemplatesPath(fp), {
      distro: 'ubuntu-24.04',
    })
    assert.equal(added.status, 200, added.text)
    assert.deepEqual(added.json.steps, [
      'Made the template mason-ubuntu-2404 (9000)',
    ])
    assert.deepEqual(
      helperCalls.find(([op]) => op === 'proxmox.template')![1],
      { distro: 'ubuntu-24.04', storage: 'local-zfs', bridge: 'vmbr0' },
    )
    assert.deepEqual(
      (await facts()).images.map((image) => image.id),
      ['9000'],
    )
  })

  it('U5.22 takes a pool on a template, refusing more cores or memory than the node has to give', async () => {
    const refused = await c.api('POST', '/api/v2/cloud/pools', {
      name: 'pve-linux',
      type: 'pve-pool',
      account: `host:${fp}`,
      image: '9000',
      cpus: '6',
    })
    assert.equal(refused.status, 400)
    assert.match(refused.text, /pool.cpus is a whole number from 1 to 5/)
    const memory = await c.api('POST', '/api/v2/cloud/pools', {
      name: 'pve-linux',
      type: 'pve-pool',
      account: `host:${fp}`,
      image: '9000',
      memoryGb: '30',
    })
    assert.match(memory.text, /pool.memoryGb is a whole number from 1 to 29/)
    const made = await c.api('POST', '/api/v2/cloud/pools', {
      name: 'pve-linux',
      type: 'pve-pool',
      account: `host:${fp}`,
      image: '9000',
      cpus: '2',
      memoryGb: '2',
      maxNodes: '2',
    })
    assert.equal(made.status, 201, made.text)
    assert.deepEqual(
      [made.json.provider, made.json.size],
      ['proxmox', '2c-2g-10d'],
    )
  })

  it('U5.23 places no stage on a --vm-host worker, labelled for setup or not', async () => {
    const id = await run('pve')
    await new Promise((resolve) => setTimeout(resolve, 2000))
    const waiting = c.master.master!.run(id) as Json
    assert.equal(waiting.status, 'queued', JSON.stringify(waiting))
    // The same type: only --vm-host keeps a stage off espresso2.
    await c.startWorker({ name: 'linux', type: 'pve-linux' })
    const done = await c.until(
      () => {
        const value = c.master.master!.run(id) as Json
        return value.status === 'succeeded' ? value : undefined
      },
      60_000,
      'the run finishes on the other worker',
    )
    const stages = (done.stages ?? []) as Json[]
    assert.ok(stages.length > 0)
    for (const stage of stages)
      assert.equal(stage.workerName, 'linux', JSON.stringify(stage))
  })

  it('U5.24 makes a pool machine as a linked clone whose identity and first boot are its cloud-init user data, checked through its guest agent', async () => {
    const id = await run('pvepool')
    const vm = await c.until(
      () =>
        [...fake.vms.values()].find((entry) =>
          entry.name.startsWith('mason-pool-'),
        ),
      30_000,
      'the pool makes a VM',
    )
    assert.equal(vm.parent, 9000)
    assert.equal(vm.cores, 2)
    assert.equal(vm.memory, 2048)
    const snippet = readFileSync(
      path.join(dir, 'snippets', 'snippets', `${vm.name}.yaml`),
      'utf8',
    )
    assert.match(snippet, /mason-install\.sh/)
    assert.match(
      snippet,
      new RegExp(`mason-install\\.sh --version ${version}\\n`),
    )
    assert.match(snippet, /qemu-guest-agent/)
    // Its own host name first, then the pool's script.
    const named = snippet.indexOf(
      `printf '%s\\n' '${vm.name}' > "$R/etc/hostname"`,
    )
    assert.ok(named > 0 && named < snippet.indexOf('mason-install.sh'), snippet)
    // Only the check of how its first boot went runs through the guest agent.
    await c.until(
      () => fake.scripts.length > 0 || undefined,
      30_000,
      'the first boot is checked',
    )
    for (const script of fake.scripts)
      assert.match(script, /\/var\/lib\/mason-first-boot\/mason-pool-/)
    await c.api('POST', `/api/v2/runs/${id}/cancel`, {})
    // A machine whose pool was deleted is still named for the node's
    // backend, Proxmox, while it finishes its stage.
    c.master
      .master!.database.db.prepare(
        "INSERT INTO cloud_machines (pool,account,fingerprint,size,state,created_at) VALUES ('deleted',?,'fp-orphan','2c-2g-20d','ready',0)",
      )
      .run(`host:${fp}`)
    assert.equal(c.master.master!.pools.providerKindOf('fp-orphan'), 'proxmox')
  })
})
