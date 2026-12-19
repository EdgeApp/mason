import assert from 'node:assert/strict'
import { version } from '../../version.js'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { cluster, type Cluster } from '../../test/cluster.js'
import { walkOn } from '../scheduler.js'
import type { PoolAnswer } from './pools.js'
import type { GraphStage } from '../../pipeline/graph.js'
import type { NodeSelector } from '../../../types/mason/index.js'
import { FakeCloud } from '../../test/fakeCloud.js'

// Runs are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const admin = { role: 'admin' as const, label: 'paul' }
const LINUX_POOL = {
  name: 'linux',
  type: 'linux',
  account: 'do',
  region: 'sfo3',
  size: 's-1vcpu-1gb',
  image: 'ubuntu-24-04-x64',
}

describe('A master whose only nodes are cloud machines', function () {
  this.timeout(120_000)
  let c: Cluster
  let cloud: FakeCloud

  before(async () => {
    const dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'cloud-only-'),
    )
    cloud = new FakeCloud(dir)
    c = await cluster(path.join(dir, 'cluster'), {
      workers: [],
      masterOptions: {
        cloud: {
          provider: () => cloud,
          publicAddress: async () => '203.0.113.7',
          // The master's GitHub release, without the network.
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
    await master.settings.set(admin, 'host', {
      origin: 'https://builds.example.test',
    })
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
    await master.settings.set(admin, 'cloudAccounts', {
      accounts: [
        {
          id: 'do',
          name: 'DigitalOcean',
          provider: 'digitalocean',
          key: 'dop_v1_' + 'c'.repeat(64),
        },
      ],
    })
    // Made with the defaults: a cloud-account pool's machines build and
    // run no setup.
    await master.settings.set(admin, 'cloud', { pools: [LINUX_POOL] })
    const repo = c.repo('fixtures/cloud-only')
    repo.commit({
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  // Any of these: the pool's linux machine takes it by the second.
  m.stage('hello', { on: [{ os: 'windows' }, 'linux'], run: hello })
}
export async function hello(ctx: Stage) {
  return { node: ctx.node.name }
}
`,
    })
    master.saveProject(admin, 'cloud-only', {
      repository: repo.url,
      rules: [{ pattern: '*', mode: 'request' }],
    })
  })
  after(async () => {
    await c?.close()
    await cloud?.close()
  })

  it('M9 a cloud-account pool made with the defaults starts no machine for a setup, which waits for a node labelled setup', async () => {
    const master = c.master.master!
    // No in-process worker: an existing master without --worker.
    assert.equal(
      master.registry.list().some((node) => node.host === 'in-process'),
      false,
    )
    const pool = master.pools.pool('linux')!
    assert.deepEqual([pool.type, pool.labels], ['linux', ['builder']])
    const created = await c.api('POST', '/api/v2/runs', {
      project: 'cloud-only',
      branch: 'master',
    })
    assert.equal(created.status, 202, created.text)
    const id = created.json.id as string
    const setup = await c.until(
      () =>
        (c.master.master!.run(id) as Json).stages.find(
          (entry: Json) =>
            entry.name === '@setup' && /labelled setup/.test(entry.reason),
        ),
      10_000,
      'the setup waiting for a setup node',
    )
    assert.equal(
      setup.reason,
      "No connected node is labelled setup, and no cloud pool's machines are: label a node or pool setup to run setup",
    )
    // A tick later still nothing is started.
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(cloud.created.length, 0)
    const cancelled = await c.api('POST', `/api/v2/runs/${id}/cancel`, {})
    assert.equal(cancelled.status, 200, cancelled.text)
    // Labelled setup, the pool's machines run setup again (U3.6).
    await master.settings.set(admin, 'cloud', {
      pools: [{ ...LINUX_POOL, labels: ['setup'] }],
    })
  })

  it('U3.6 starts a pool machine for a setup when no worker is connected, then runs the stage there', async () => {
    const created = await c.api('POST', '/api/v2/runs', {
      project: 'cloud-only',
      branch: 'master',
    })
    assert.equal(created.status, 202, created.text)
    const id = created.json.id as string
    const run = (): Json => c.master.master!.run(id)
    const setup = await c.until(
      () => {
        const value = run()
        const stage = value.stages.find(
          (entry: Json) => entry.name === '@setup',
        )
        // After the first check of the GitHub release, the pool starts one.
        return /Starting a linux machine|Waiting for a linux machine/.test(
          stage?.reason ?? '',
        )
          ? stage
          : undefined
      },
      10_000,
      'the setup waiting for a machine',
    )
    assert.match(
      setup.reason,
      /Starting a linux machine|Waiting for a linux machine to start/,
    )
    const done = await c.until(
      () =>
        ['succeeded', 'failed'].includes(run().status) ? run() : undefined,
      60_000,
      'the run',
    )
    assert.equal(done.status, 'succeeded', JSON.stringify(done.stages))
    assert.equal(cloud.created.length, 1)
  })

  it('U3.7/U2.7 a selector list stops at the first pool serving it, by the real pool answers', async () => {
    const master = c.master.master!
    const linux = {
      name: 'linux',
      type: 'linux',
      account: 'do',
      region: 'sfo3',
      size: 's-1vcpu-1gb',
      image: 'ubuntu-24-04-x64',
    }
    // The linux pool is full with its one machine; a spare pool could start one.
    await master.settings.set(admin, 'cloud', {
      pools: [
        { ...linux, maxNodes: 1 },
        { ...linux, name: 'spare', type: 'spare' },
      ],
    })
    const created = cloud.created.length
    const stage = {
      name: 'list',
      on: ['linux', 'spare'],
    } as unknown as GraphStage
    // With no free node, the walk asks each entry's pool in turn.
    const poolReason = (
      on: GraphStage,
      demand: (entry: NodeSelector) => PoolAnswer | undefined,
      makesMacs?: (entry: NodeSelector) => boolean | undefined,
    ): string | undefined =>
      walkOn(on, {
        free: () => undefined,
        demand,
        ...(makesMacs == null ? {} : { makesMacs }),
      }).reason
    const full = master.pools.demand('linux')
    assert.equal(full?.serving, true, full?.reason)
    assert.equal(
      poolReason(stage, (entry) => master.pools.demand(entry)),
      'The linux pool is at its 1-machine limit',
    )
    assert.equal(cloud.created.length, created)
    // A type no pool backs is passed over; the spare pool starts its machine.
    assert.equal(
      poolReason({ ...stage, on: ['nope', 'spare'] } as typeof stage, (entry) =>
        master.pools.demand(entry),
      ),
      'Starting a spare machine',
    )
    await c.until(
      () => cloud.created.length > created || undefined,
      10_000,
      'the spare machine',
    )
    // A stage that needs Xcode never asks a Linux pool for a machine.
    const machines = cloud.created.length
    assert.equal(master.pools.makesMacs('linux'), false)
    assert.equal(
      poolReason(
        { ...stage, tools: { cocoapods: '1.16.2' } } as typeof stage,
        (entry) => master.pools.demand(entry),
        (entry) => master.pools.makesMacs(entry),
      ),
      undefined,
    )
    assert.equal(cloud.created.length, machines)
    await master.settings.set(admin, 'cloud', { pools: [linux] })
  })

  it('passes over a browser pool of the type, listed first, for a stage and a setup', async () => {
    const master = c.master.master!
    await master.settings.set(admin, 'cloud', {
      pools: [
        { ...LINUX_POOL, name: 'browsers', browsers: { generic: 2 } },
        { ...LINUX_POOL, labels: ['setup'] },
      ],
    })
    const browsers = master.pools.pool('browsers')!
    // Saved as a browser pool: the type the body named, and no labels.
    assert.deepEqual(
      [browsers.type, browsers.labels, browsers.browsers],
      ['linux', [], { generic: 2, gpu: 0, videoDecode: 0, hevc: 0 }],
    )
    assert.deepEqual(
      master.pools.poolsFor('linux').map((pool) => pool.name),
      ['linux'],
    )
    const stage = master.pools.demand('linux')
    assert.equal(stage?.pool, 'linux', stage?.reason)
    assert.deepEqual(stage?.skipped, [])
    const setup = master.pools.setupAnswer()
    assert.equal(setup?.pool, 'linux', setup?.reason)
    // The listing carries each pool's browsers.
    const listed = await c.api('GET', '/api/v2/cloud/pools')
    assert.equal(listed.status, 200, listed.text)
    assert.deepEqual(
      (listed.json as Json[]).map((pool) => [pool.name, pool.browsers]),
      [
        ['browsers', { generic: 2, gpu: 0, videoDecode: 0, hevc: 0 }],
        ['linux', undefined],
      ],
    )
    await master.settings.set(admin, 'cloud', { pools: [LINUX_POOL] })
  })
})
