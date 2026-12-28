import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { asTestMachine, type TestMachine } from '../shared/api/index.js'
import type { FakeMonitor } from '../test/fakeMachine.js'
import { proofLog } from '../test/proofLog.js'
import { testerRig, type TesterRig } from '../test/testerRig.js'
import { localOperator } from './roles.js'
import type { Master } from './runtime.js'

// API responses are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const MINUTE = 60_000

describe('Test machine monitoring, over HTTP and SSH', function () {
  this.timeout(120_000)
  let rig: TesterRig
  let master: Master
  let key: string
  const clock = { now: Date.UTC(2026, 11, 28, 12) }

  before(async () => {
    rig = await testerRig(
      mkdtempSync(
        path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'monitoring-'),
      ),
      {
        now: (): number => clock.now,
        // The test runs every pass itself, by its own clock.
        testMachines: { monitorMs: 3_600_000, reaperMs: 3_600_000 },
      },
    )
    master = rig.c.master.master!
    key = master.keys.create(localOperator, {
      name: 'tests',
      role: 'manager',
      permissions: ['testMachines.lease'],
    }).token
  })
  after(async () => {
    await rig?.close()
  })

  const call = async (
    method: string,
    route: string,
    body?: Json,
    as = key,
  ): Promise<Json> => {
    const reply = await rig.c.api(method, route, body, as)
    assert(reply.status < 300, `${method} ${route}: ${reply.text}`)
    return reply.json
  }
  /** Makes the pools, each at most 9 machines of the smallest droplet. */
  const pools = async (
    settings: Record<string, Record<string, unknown>>,
  ): Promise<void> => {
    await master.settings.set(localOperator, 'cloud', {
      monthlyBudget: 200,
      pools: Object.entries(settings).map(([name, fields]) => ({
        name,
        type: 'linux',
        account: 'do',
        region: 'nyc3',
        size: 's-1vcpu-2gb',
        image: 'ubuntu-24-04-x64',
        labels: ['tester'],
        maxNodes: 9,
        ...fields,
      })),
    })
  }
  /** A ready machine and the monitor on it, whose uptime follows the clock. */
  const vm = async (
    ttlMinutes = 240,
  ): Promise<{ id: string; monitor: FakeMonitor }> => {
    const made = asTestMachine(
      await call('POST', '/api/v2/test-machines', {
        platform: { os: 'ubuntu', version: '24.04' },
        ttlMinutes,
        purpose: 'monitoring',
      }),
    )
    await rig.c.until(
      () => master.testMachines.row(made.id)?.state === 'ready',
      20_000,
      `${made.id} ready`,
    )
    const { monitor } = rig.cloud.guests.get(made.id)!
    const born = clock.now - 60_000
    monitor.uptime = (): number => (clock.now - born) / 1000
    return { id: made.id, monitor }
  }
  const show = async (id: string): Promise<TestMachine> =>
    asTestMachine(await call('GET', `/api/v2/test-machines/${id}`))
  const destroyed = async (id: string): Promise<boolean> =>
    await rig.c.until(
      () => master.testMachines.row(id)?.state === 'destroyed',
      20_000,
      `${id} destroyed`,
    )

  it('E1 a machine’s reading reaches the API after two passes, and goes with the machine', async () => {
    await pools({ testers: {} })
    const { id, monitor } = await vm()
    Object.assign(monitor.reading, {
      cores: 1,
      load: [0.42, 0.3, 0.1],
      cpuPeakPercent: 48,
    })
    await master.monitors.tick()
    assert.equal((await show(id)).monitor, undefined)
    clock.now += 2 * MINUTE
    await master.monitors.tick()
    const { monitor: first, monitorError } = await show(id)
    assert.equal(monitorError, undefined)
    assert.deepEqual(first, {
      at: clock.now,
      cpuPercent: undefined,
      cpuPeakPercent: 48,
      load: [0.42, 0.3, 0.1],
      memoryUsedBytes: 300_000_000,
      memoryTotalBytes: 2_000_000_000,
      diskUsedBytes: 5_000_000_000,
      diskTotalBytes: 50_000_000_000,
      receivedKbps: undefined,
      sentKbps: undefined,
    })
    assert.equal(monitor.installs.length, 1)
    monitor.reading.busySeconds += 30
    monitor.reading.sentBytes += 1_500_000
    clock.now += 2 * MINUTE
    await master.monitors.tick()
    const listed = (await call('GET', '/api/v2/test-machines?live=1')) as Json[]
    const { cpuPercent, sentKbps } = listed.find(
      (machine) => machine.id === id,
    ).monitor
    assert.deepEqual([cpuPercent, sentKbps], [25, 100])
    proofLog(
      `GET /api/v2/test-machines/${id}`,
      JSON.stringify((await show(id)).monitor),
    )
    await call('DELETE', `/api/v2/test-machines/${id}`)
    await destroyed(id)
    const gone = await show(id)
    assert.equal(gone.monitor, undefined)
    assert.equal(gone.monitorError, undefined)
  })
})
