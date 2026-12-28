import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import ssh2, { type Client as SshClient } from 'ssh2'
import { asTestMachine, type TestMachine } from '../shared/api/index.js'
import type { FakeMonitor } from '../test/fakeMachine.js'
import { proofLog } from '../test/proofLog.js'
import { certAuth, run } from '../test/ssh2ProxyClient.js'
import { testerRig, type TesterRig } from '../test/testerRig.js'
import { sshKeyPair } from './relay/onward.js'
import { certKey } from './relay/sshCert.js'
import { localOperator } from './roles.js'
import type { Master } from './runtime.js'

// API responses are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const MINUTE = 60_000
const IDLE =
  'idle: 30 minutes with no SSH traffic, CPU below 0.5% and outbound below 2 kbps'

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
  /** An SSH session on a machine, through the relay with a certificate the API trades. */
  const session = async (id: string): Promise<SshClient> => {
    const pair = sshKeyPair()
    const { certificate } = await call(
      'POST',
      `/api/v2/test-machines/${id}/ssh-certificate`,
      { publicKey: pair.public },
    )
    const client = new ssh2.Client()
    await new Promise<void>((resolve, reject) => {
      client.once('ready', resolve)
      client.once('error', reject)
      client.connect({
        sock: master.relay.connect(id),
        username: id,
        authHandler: certAuth(id, certKey(pair.private, certificate as string)),
        hostVerifier: () => true,
      })
    })
    return client
  }
  /** A collection and a tick of the reaper every 2 minutes, `each` before them, and the removals they begin. */
  const minutes = async (
    count: number,
    each: (minute: number) => unknown = () => undefined,
  ): Promise<void> => {
    for (let minute = 2; minute <= count; minute += 2) {
      clock.now += 2 * MINUTE
      await each(minute)
      await master.monitors.tick()
      await master.reaper.tick()
      const { retiring } = master.monitors as unknown as {
        retiring: Map<string, Promise<void>>
      }
      await Promise.all(retiring.values())
    }
  }
  const state = (id: string): string => master.testMachines.row(id)!.state
  /** Changes one pool's settings, as an admin does while its machines run. */
  const setTester = async (
    name: string,
    fields: Record<string, unknown>,
  ): Promise<void> => {
    const { pools } = master.settings.value('cloud') as unknown as {
      pools: Array<Record<string, unknown>>
    }
    await master.settings.set(localOperator, 'cloud', {
      monthlyBudget: 200,
      pools: pools.map((pool) =>
        pool.name === name ? { ...pool, ...fields } : pool,
      ),
    } as never)
  }
  /** A ready machine and the monitor on it, whose uptime follows the clock. */
  const vm = async (
    ttlMinutes = 240,
    more: Record<string, unknown> = {},
  ): Promise<{ id: string; monitor: FakeMonitor }> => {
    const made = asTestMachine(
      await call('POST', '/api/v2/test-machines', {
        platform: { os: 'ubuntu', version: '24.04' },
        ttlMinutes,
        purpose: 'monitoring',
        ...more,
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

  it('E2 a pool’s idle machines go, and used ones stay until they are not', async () => {
    await pools({ testers: {} })
    const [quiet, used, open, sending, kept] = [
      await vm(),
      await vm(),
      await vm(),
      await vm(),
      await vm(),
    ]
    const all = [quiet, used, open, sending, kept]
    await master.monitors.tick()
    await minutes(2)
    for (const { id } of all) assert((await show(id)).monitor != null)
    const talking = await session(used.id)
    const silent = await session(open.id)
    const ended = once(silent, 'close')
    const before = rig.cloud.deleted.length
    let working = true
    const use = async (minute: number): Promise<void> => {
      if (!working) return
      sending.monitor.reading.sentBytes += 300_000
      if (minute % 10 !== 0) return
      await run(talking, 'echo x')
      const answer = await call('POST', `/api/v2/test-machines/${kept.id}/keep`)
      assert.equal(answer.id, kept.id)
      assert.equal('idleSince' in answer, false)
    }
    await minutes(36, use)
    for (const { id } of [quiet, open]) {
      await destroyed(id)
      const gone = await show(id)
      assert.equal(gone.reason, IDLE)
      proofLog(
        `after 36 minutes: GET /api/v2/test-machines/${id} (${id === quiet.id ? 'quiet' : 'a silent open session'})`,
        `${gone.state}: ${gone.reason}`,
      )
    }
    await ended
    assert.deepEqual(
      rig.cloud.deleted.slice(before).sort(),
      [quiet.id, open.id].sort(),
    )
    for (const [what, { id }] of Object.entries({
      'a byte over SSH every 10 minutes': used,
      '20 kbps sent': sending,
      'keep every 10 minutes': kept,
    })) {
      assert.equal(state(id), 'ready', what)
      proofLog(
        `after 36 minutes: GET /api/v2/test-machines/${id} (${what})`,
        (await show(id)).state,
      )
    }
    working = false
    await minutes(36)
    for (const { id } of [used, sending, kept]) {
      await destroyed(id)
      assert.equal((await show(id)).reason, IDLE)
      proofLog(
        `36 minutes after its use ended: GET /api/v2/test-machines/${id}`,
        `destroyed: ${IDLE}`,
      )
    }
    talking.end()
  })

  it('E3 the settings are each pool’s own, change for running machines, and its hours end one in use', async () => {
    await pools({
      ten: { testerIdleMinutes: 10, maxNodes: 2 },
      sixty: {
        testerIdleMinutes: 60,
        size: 's-4vcpu-8gb',
        testerMaxHours: 720,
      },
    })
    const first = await vm()
    const deaf = await vm()
    const second = await vm()
    assert.deepEqual(
      [first, deaf, second].map(({ id }) => master.testMachines.row(id)!.pool),
      ['ten', 'ten', 'sixty'],
    )
    await master.monitors.tick()
    await minutes(2)
    deaf.monitor.answer = 'nonsense'
    await minutes(16)
    await destroyed(first.id)
    assert.equal(
      (await show(first.id)).reason,
      IDLE.replace('30 minutes', '10 minutes'),
    )
    const waiting = await show(second.id)
    assert.equal(waiting.state, 'ready')
    assert.equal(waiting.idleEndsAt, waiting.idleSince! + 60 * MINUTE)
    proofLog(
      'after 16 quiet minutes: the pools at 10 and 60 minutes',
      `${first.id} (ten): destroyed\n${second.id} (sixty): ready, idleEndsAt ${new Date(waiting.idleEndsAt!).toISOString()}`,
    )
    await setTester('sixty', { testerIdleMinutes: 10 })
    await minutes(2)
    await destroyed(second.id)
    await minutes(46)
    assert.equal(state(deaf.id), 'ready')
    assert.match((await show(deaf.id)).monitorError!, /./)
    proofLog(
      `an hour after its last reading: GET /api/v2/test-machines/${deaf.id}`,
      `ready, monitorError: ${(await show(deaf.id)).monitorError}`,
    )
    await call('DELETE', `/api/v2/test-machines/${deaf.id}`)
    await destroyed(deaf.id)

    await pools({ short: { testerMaxHours: 2 } })
    const busy = await vm(24 * 60)
    const { readyAt, expiresAt } = await show(busy.id)
    assert.equal(expiresAt, readyAt! + 120 * MINUTE)
    const work = (): void => {
      busy.monitor.reading.busySeconds += 110
    }
    await master.monitors.tick()
    await minutes(118, work)
    assert.equal(state(busy.id), 'ready')
    await minutes(2, work)
    await destroyed(busy.id)
    const gone = await show(busy.id)
    assert.equal(gone.reason, 'hours: up for 2 hours')
    proofLog(
      `a busy machine in a pool of 2 hours up, asked for 24: GET /api/v2/test-machines/${busy.id}`,
      `expiresAt ${new Date(expiresAt).toISOString()}\n${gone.state}: ${gone.reason}`,
    )
  })

  describe('U10 keep, and what the answers say', () => {
    const keep = async (id: string, as?: string): Promise<[number, Json]> => {
      const reply = await rig.c.api(
        'POST',
        `/api/v2/test-machines/${id}/keep`,
        undefined,
        as ?? key,
      )
      return [reply.status, reply.json]
    }
    const token = (
      name: string,
      permissions: string[],
      role: 'manager' | 'admin' = 'manager',
    ): string =>
      master.keys.create(localOperator, {
        name,
        role,
        permissions,
      }).token

    it('is the owner’s and a manager’s; another’s machine is 404, a caller without the permission 403, one destroyed 409', async () => {
      await pools({ testers: {} })
      const { id } = await vm()
      const missing = { error: `No test machine ${id}` }
      assert.equal((await keep(id))[0], 200)
      const manage = ['testMachines.lease', 'testMachines.manage']
      assert.equal((await keep(id, token('manage', manage, 'admin')))[0], 200)
      const other = token('other', ['testMachines.lease'])
      assert.deepEqual(await keep(id, other), [404, missing])
      const reader = token('reader', ['settings.read'])
      assert.equal((await keep(id, reader))[0], 403)
      const { db } = master.database
      const set = (state: string): void => {
        db.prepare('UPDATE test_machines SET state=? WHERE id=?').run(state, id)
      }
      for (const [state, status] of [
        ['init-failed', 200],
        ['snapshotting', 200],
        ['restoring', 200],
        ['creating', 409],
        ['initializing', 409],
        ['ready', 200],
      ] as const) {
        set(state)
        assert.equal((await keep(id))[0], status, state)
      }
      assert.equal(
        db
          .prepare(
            "SELECT count(*) n FROM audit WHERE target=? AND action LIKE '%keep%'",
          )
          .get(id)!.n,
        0,
      )
      await call('DELETE', `/api/v2/test-machines/${id}`)
      await destroyed(id)
      assert.deepEqual(await keep(id), [
        409,
        { error: `Test machine ${id} is destroyed` },
      ])
    })

    it('shows since when a machine is idle and when it ends: moved by a keep, SSH traffic, a snapshot and the pool’s minutes', async () => {
      await pools({ testers: {} })
      const { id, monitor } = await vm()
      await master.monitors.tick()
      // The CPU stops 10 minutes after the last SSH traffic.
      const client = await session(id)
      await minutes(10, () => {
        monitor.reading.busySeconds += 100
      })
      assert.equal((await show(id)).idleSince, undefined)
      const stopped = clock.now
      await minutes(12)
      const { idleSince, idleEndsAt } = await show(id)
      assert(idleSince! >= stopped && idleSince! <= stopped + 4 * MINUTE)
      assert.equal(idleEndsAt, idleSince! + 30 * MINUTE)
      const listed = (await call(
        'GET',
        '/api/v2/test-machines?live=1',
      )) as Json[]
      assert.equal(listed.find((one) => one.id === id).idleSince, idleSince)
      await setTester('testers', { testerIdleMinutes: 40 })
      assert.equal((await show(id)).idleEndsAt, idleSince! + 40 * MINUTE)

      /** An act starts the time again, at the first reading after it. */
      const restarts = async (act: () => Promise<unknown>): Promise<void> => {
        await minutes(4)
        assert((await show(id)).idleSince != null)
        clock.now += 1
        await act()
        assert.equal((await show(id)).idleSince, undefined)
        await minutes(4)
        assert.equal((await show(id)).idleSince, clock.now - 2 * MINUTE)
      }
      await restarts(async () => await keep(id))
      await restarts(async () => await run(client, 'echo x'))
      let snapshot!: string
      await restarts(async () => {
        const taken = await call(
          'POST',
          `/api/v2/test-machines/${id}/snapshots`,
          { mode: 'live' },
        )
        snapshot = taken.id as string
        await rig.c.until(
          () => master.testSnapshots.row(snapshot)?.state === 'available',
          // The fake machine runs this computer's own `sync` first.
          90_000,
          'the snapshot',
        )
      })
      client.end()
      await call('DELETE', `/api/v2/test-machines/${id}`)
      await destroyed(id)
    })

    it('answers the earlier of the TTL’s end and the hours up once ready, and the TTL’s alone on create', async () => {
      await pools({ testers: { testerMaxHours: 2 } })
      const made = asTestMachine(
        await call('POST', '/api/v2/test-machines', {
          platform: { os: 'ubuntu', version: '24.04' },
          ttlMinutes: 240,
          purpose: 'monitoring',
        }),
      )
      assert.equal(made.expiresAt, made.createdAt + 240 * MINUTE)
      await rig.c.until(() => state(made.id) === 'ready', 20_000, 'ready')
      const { readyAt, expiresAt } = await show(made.id)
      assert.equal(expiresAt, readyAt! + 120 * MINUTE)
      const listed = (await call(
        'GET',
        '/api/v2/test-machines?live=1',
      )) as Json[]
      assert.equal(
        listed.find((one) => one.id === made.id).expiresAt,
        expiresAt,
      )
      await setTester('testers', { testerMaxHours: 3 })
      assert.equal((await show(made.id)).expiresAt, readyAt! + 180 * MINUTE)
      await setTester('testers', { testerMaxHours: 5 })
      assert.equal((await show(made.id)).expiresAt, made.expiresAt)
      await call('DELETE', `/api/v2/test-machines/${made.id}`)
      await destroyed(made.id)
    })
  })
})
