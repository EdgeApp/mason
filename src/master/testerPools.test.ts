import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, afterEach, before, describe, it } from 'mocha'
import { asPools, asTestMachine } from '../shared/api/index.js'
import type { Cluster, ReplyHeaders } from '../test/cluster.js'
import { testerRig, type TestCloud, type TesterRig } from '../test/testerRig.js'
import { localOperator } from './roles.js'

// API responses are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

describe('Tester pools', function () {
  this.timeout(120_000)
  let rig: TesterRig
  let c: Cluster
  let cloud: TestCloud
  let host: TesterRig['host']
  let hostAccount: string
  let key: string
  let log: string[] = []

  before(async () => {
    const dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'tester-pools-'),
    )
    rig = await testerRig(dir)
    ;({ c, cloud, host } = rig)
    hostAccount = rig.hostAccount
    const master = c.master.master!
    key = master.keys.create(localOperator, {
      name: 'tests',
      role: 'manager',
      permissions: ['testMachines.lease'],
    }).token
  })
  afterEach(async () => {
    log = []
    for (const machine of (await call('GET', '?all=1', undefined, c.admin))
      .json as Json[])
      if (machine.state !== 'destroyed') await destroy(machine.id)
    host.created.splice(0)
    cloud.created.splice(0)
  })
  after(async () => {
    await rig?.close()
  })

  const say = (line: string): void => {
    log.push(line)
  }
  const saveLog = (file: string): void => {
    const dir = process.env.MASON_PROOF_DIR
    if (dir != null) writeFileSync(path.join(dir, file), log.join('\n') + '\n')
  }
  const call = async (
    method: string,
    suffix = '',
    body?: Json,
    as = key,
  ): Promise<{
    status: number
    json: Json
    text: string
    headers: ReplyHeaders
  }> => await c.api(method, `/api/v2/test-machines${suffix}`, body, as)

  /** Asks for a machine of a size, as the log shows it. */
  const ask = async (
    minCores: number,
    minMemoryGb: number,
  ): Promise<{ status: number; json: Json; headers: ReplyHeaders }> => {
    const reply = await call('POST', '', {
      platform: { os: 'ubuntu', version: '24.04' },
      minCores,
      minMemoryGb,
      ttlMinutes: 30,
      purpose: 'tester pools',
    })
    say(
      `$ POST /api/v2/test-machines  ubuntu 24.04, at least ${minCores} vCPUs and ${minMemoryGb} GB`,
    )
    if (reply.status === 201) {
      const made = asTestMachine(reply.json)
      const price = Number(
        c.master
          .master!.database.db.prepare(
            'SELECT price_hourly FROM test_machines WHERE id=?',
          )
          .get(made.id)!.price_hourly,
      )
      say(
        `  201 ${made.id}: pool ${made.pool}, ${made.cores} vCPUs and ${made.memoryGb} GB, $${price} an hour`,
      )
    } else {
      const wait = reply.headers.get('retry-after')
      say(
        `  ${reply.status}${wait == null ? '' : ` Retry-After: ${wait}`} ${JSON.stringify(reply.json)}`,
      )
    }
    return reply
  }
  const made = async (cores: number, memoryGb: number): Promise<Json> => {
    const reply = await ask(cores, memoryGb)
    assert.equal(reply.status, 201, JSON.stringify(reply.json))
    return reply.json
  }
  const destroy = async (id: string): Promise<void> => {
    const reply = await call('DELETE', `/${id}`, undefined, c.admin)
    assert.equal(reply.status, 202, reply.text)
    await c.until(
      () => c.master.master!.testMachines.row(id)?.state === 'destroyed',
      20_000,
      `${id} destroyed`,
    )
    say(`$ DELETE /api/v2/test-machines/${id}\n  202, then destroyed`)
  }
  const setPools = async (pools: Json[]): Promise<void> => {
    await c.master.master!.settings.set(localOperator, 'cloud', {
      monthlyBudget: 200,
      pools,
    })
    for (const pool of pools)
      say(
        `# pool ${pool.name}: ${pool.size ?? `${pool.cpus} vCPUs, ${pool.memoryGb} GB on a Proxmox host`}, at most ${pool.maxNodes}, labels ${pool.labels.join(', ')}`,
      )
  }
  const droplets = (
    name: string,
    size: string,
    maxNodes: number,
    labels = ['tester'],
  ): Json => ({
    name,
    type: 'linux',
    account: 'do',
    region: 'nyc3',
    size,
    image: 'ubuntu-24-04-x64',
    labels,
    maxNodes,
    ttlMinutes: 1,
  })
  const sizesMade = (): string[] => cloud.created.map((spec) => spec.size)

  it('E1 builds and test machines share one maximum: the machine past it is a 503, a build waits, and a place freed starts it', async () => {
    await setPools([
      droplets('shared', 's-4vcpu-8gb', 3, ['builder', 'tester']),
    ])
    const three = [await made(4, 8), await made(4, 8), await made(4, 8)]
    assert.deepEqual(
      three.map((machine) => machine.pool),
      ['shared', 'shared', 'shared'],
    )
    await c.until(
      () => cloud.created.length === 3,
      10_000,
      'the three droplets made',
    )
    assert.deepEqual(sizesMade(), Array(3).fill('s-4vcpu-8gb'))
    const refused = await ask(4, 8)
    assert.equal(refused.status, 503)
    assert.deepEqual(refused.json, {
      error: 'No room for this test machine: shared is at its 3-machine limit',
      code: 'pools-full',
      failed: [],
    })
    assert.equal(refused.headers.get('retry-after'), '30')
    const listed = asPools((await c.api('GET', '/api/v2/cloud/pools')).json)[0]!
    assert.deepEqual([listed.testMachines, listed.machines.length], [3, 0])

    const run = await c.api('POST', '/api/v2/runs', {
      project: 'tests',
      branch: 'master',
    })
    assert.equal(run.status, 202, run.text)
    const id = run.json.id as string
    const stage = (): Json =>
      (c.master.master!.run(id) as Json).stages.find(
        (entry: Json) => entry.name === 'linux',
      )
    const limit = 'The shared pool is at its 3-machine limit'
    await c.until(
      () => String(stage()?.reason).includes(limit),
      30_000,
      'the build waits at the limit',
    )
    say(`$ POST /api/v2/runs\n  the build waits: ${stage().reason}`)
    assert.equal(cloud.created.length, 3)
    await destroy(three[0]!.id)
    await c.until(
      () => (c.master.master!.run(id) as Json).status === 'succeeded',
      60_000,
      'the build runs on a machine of the pool',
    )
    say('$ GET /api/v2/runs/<id>\n  succeeded, on a machine the pool made')
    assert.deepEqual(sizesMade(), Array(4).fill('s-4vcpu-8gb'))
    saveLog('shared-maximum.log')
  })

  it('E2 a request takes the cheapest pool that fits, and the next while that one is full; a VM host’s comes before any paid one', async () => {
    const paid = [
      droplets('small', 's-1vcpu-2gb', 1),
      droplets('middle', 's-4vcpu-8gb', 3),
      droplets('large', 's-16vcpu-32gb', 3),
    ]
    await setPools(paid)
    const first = await made(1, 2)
    const others = [await made(4, 8), await made(8, 16), await made(16, 32)]
    assert.deepEqual(
      [first, ...others].map((machine) => machine.pool),
      ['small', 'middle', 'large', 'large'],
    )
    assert.deepEqual(
      others.map((machine) => machine.size),
      ['s-4vcpu-8gb', 's-16vcpu-32gb', 's-16vcpu-32gb'],
    )
    assert.equal((await made(1, 2)).pool, 'middle')
    await setPools([
      ...paid,
      {
        name: 'proxmox',
        type: 'pve',
        account: hostAccount,
        image: '9000',
        cpus: 4,
        memoryGb: 18,
        diskGb: 40,
        labels: ['tester'],
        maxNodes: 1,
      },
    ])
    // A place in the paid pool, so price alone decides.
    await destroy(first.id)
    const local = await made(1, 2)
    assert.deepEqual(
      [local.pool, local.cores, local.memoryGb, local.provider],
      ['proxmox', 4, 18, `proxmox ${hostAccount}`],
    )
    assert.equal((await made(1, 2)).pool, 'small')
    const tooBig = await ask(32, 1)
    assert.equal(tooBig.status, 422)
    assert.equal(
      tooBig.json.error,
      'No size has 32 cores for ubuntu 24.04 in the tester pools',
    )
    await c.until(
      () => c.master.master!.testMachines.row(local.id)?.state === 'ready',
      20_000,
      'the VM ready',
    )
    assert.deepEqual(
      host.created.map((spec) => [spec.cpus, spec.memoryGb, spec.diskGb]),
      [[4, 18, 40]],
    )
    saveLog('lowest-price-first.log')
  })

  it('E3 with no pool labelled tester no machine is made; one made before the label went still answers and is destroyed', async () => {
    const none = 'No pool serves test machines: add the tester label to a pool'
    await setPools([droplets('builds', 's-1vcpu-2gb', 2, ['builder'])])
    const refused = await ask(1, 1)
    assert.deepEqual([refused.status, refused.json.error], [409, none])
    assert.equal(cloud.created.length, 0)

    await setPools([
      droplets('builds', 's-1vcpu-2gb', 2, ['builder', 'tester']),
    ])
    const machine = await made(1, 1)
    assert.equal(machine.pool, 'builds')
    const state = (): string | undefined =>
      c.master.master!.testMachines.row(machine.id)?.state
    await c.until(() => state() === 'ready', 20_000, 'the machine ready')

    await setPools([droplets('builds', 's-1vcpu-2gb', 2, ['builder'])])
    const shown = await call('GET', `/${machine.id}`)
    assert.deepEqual([shown.status, shown.json.state], [200, 'ready'])
    say(`$ GET /api/v2/test-machines/${machine.id}\n  200 ready`)
    const again = await ask(1, 1)
    assert.deepEqual([again.status, again.json.error], [409, none])
    await destroy(machine.id)
    assert.equal(cloud.created.length, 1)
    saveLog('no-pool-no-machine.log')
  })
})
