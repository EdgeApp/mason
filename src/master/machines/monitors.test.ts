import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, it } from 'mocha'
import { asTestMachine } from '../../shared/api/testMachines.js'
import type { FakeMonitor } from '../../test/fakeMachine.js'
import { RelayRig, type RigKey } from '../../test/relayRig.js'
import type { TesterSettings } from '../cloud/pools.js'
import { run } from '../../test/ssh2ProxyClient.js'
import { INSTALL_SCRIPT, MONITOR_VERSION } from './monitorScript.js'
import {
  HISTORY_MS,
  MachineMonitors,
  parseReading,
  type MachineMonitorsOptions,
} from './monitors.js'
import { Reaper } from './reaper.js'

const MINUTE = 60_000

/** The relay rig, with its machines' monitors; every VM's uptime follows the rig's clock. */
class MonitorRig extends RelayRig {
  readonly monitors: MachineMonitors
  readonly owner: RigKey
  /** The tester pools' settings, by name. */
  readonly pools = new Map<string, TesterSettings>()
  readonly reaper = new Reaper({
    now: (): number => this.clock.now,
    log: (line): void => {
      this.logs.push(line)
    },
  })
  private readonly born = this.clock.now - 500_000

  constructor(options: Partial<MachineMonitorsOptions> = {}) {
    super()
    this.owner = this.key('manager', ['testMachines.lease'])
    this.monitors = new MachineMonitors({
      database: this.database,
      machines: this.machines,
      pools: (): ReadonlyMap<string, TesterSettings> => this.pools,
      trafficAt: (id): number | undefined => this.relay.trafficAt(id),
      log: (line): void => {
        this.logs.push(line)
      },
      ...options,
    })
    for (const source of this.machines.reapSources())
      this.reaper.register(source)
    for (const source of this.monitors.reapSources())
      this.reaper.register(source)
  }

  async vm(): Promise<{ id: string; monitor: FakeMonitor }> {
    const id = await this.machine(this.owner.actor)
    const { monitor } = this.fake(id)
    monitor.uptime = (): number => (this.clock.now - this.born) / 1000
    return { id, monitor }
  }

  /** Moves the clock on, then one pass. */
  async pass(ms = 0): Promise<void> {
    this.clock.now += ms
    await this.monitors.tick()
  }

  /** A machine in a pool at the defaults, with a TTL far off, that has its first reading. */
  async tester(
    settings: TesterSettings = {},
    pool = 'testers',
  ): Promise<{ id: string; monitor: FakeMonitor }> {
    this.pools.set(pool, {
      testerIdleMinutes: 30,
      testerMaxHours: 8,
      testerCpuPercent: 0.5,
      testerSentKbps: 2,
      ...settings,
    })
    const made = await this.vm()
    this.set(made.id, {
      pool,
      expires_at: this.clock.now + 7 * 24 * 60 * MINUTE,
    })
    await this.pass()
    await this.pass()
    return made
  }

  /** Minutes with a pass every 2 of them. */
  async minutes(count: number): Promise<void> {
    for (let n = 0; n < count; n += 2) await this.pass(2 * MINUTE)
  }

  /** One tick of the reaper, and the removals it began. */
  async reap(): Promise<void> {
    await this.reaper.tick()
    await this.settled()
  }

  /** Every fresh reading begun by the reaper has ended. */
  async settled(): Promise<void> {
    const { retiring } = this.monitors as unknown as {
      retiring: Map<string, Promise<void>>
    }
    await Promise.all(retiring.values())
  }

  state(id: string): string {
    return this.machines.row(id)!.state
  }

  /** Who ended a machine, and why. */
  end(id: string): [string | null, string[]] {
    return [
      this.machines.row(id)!.reason,
      this.database.db
        .prepare(
          "SELECT via FROM audit WHERE action='testMachine.destroy' AND target=?",
        )
        .all(id)
        .map((row) => String(row.via)),
    ]
  }

  show(id: string): ReturnType<typeof asTestMachine> {
    return asTestMachine(
      JSON.parse(JSON.stringify(this.machines.get(this.owner.actor, id))),
    )
  }

  set(id: string, fields: Record<string, string | number | null>): void {
    for (const [name, value] of Object.entries(fields))
      this.database.db
        .prepare(`UPDATE test_machines SET ${name}=? WHERE id=?`)
        .run(value, id)
  }

  async close(): Promise<void> {
    await this.monitors.stop()
    await super.close()
  }
}

const rigs: MonitorRig[] = []
const rig = (options?: Partial<MachineMonitorsOptions>): MonitorRig => {
  const made = new MonitorRig(options)
  rigs.push(made)
  return made
}
afterEach(async () => {
  for (const made of rigs.splice(0)) await made.close()
})

describe('Test machine monitors', function () {
  this.timeout(60_000)

  describe('U2 installing', () => {
    it('installs a new VM’s monitor on its first pass and reads it on its second; then only reads', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      await r.pass()
      assert.deepEqual(monitor.installs, [INSTALL_SCRIPT])
      assert.equal(monitor.version, MONITOR_VERSION)
      assert.equal(r.show(id).monitor, undefined)
      assert.equal(r.show(id).monitorError, undefined)
      await r.pass(2 * MINUTE)
      assert.equal(r.show(id).monitor?.at, r.clock.now)
      await r.pass(2 * MINUTE)
      assert.equal(monitor.installs.length, 1)
      assert.equal(monitor.reads, 3)
    })

    it('installs again over another version, a stopped service, and a disk restored without it', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      monitor.version = '000000000000'
      await r.pass()
      assert.equal(monitor.installs.length, 1)
      await r.pass(2 * MINUTE)
      assert.notEqual(r.show(id).monitor, undefined)

      monitor.stoppedAt = monitor.uptime()
      await r.pass(MINUTE)
      assert.equal(monitor.installs.length, 1, '60 s behind is not stopped')
      await r.pass(2 * MINUTE)
      assert.equal(monitor.installs.length, 2)
      assert.equal(monitor.stoppedAt, undefined)
      // The master may restore it before a reading has come.
      r.machines.hold(id, 'restoring')
      monitor.version = ''
      await r.machines.resume(id, 'ready', { waitSsh: true })
      await r.pass(MINUTE)
      assert.equal(monitor.installs.length, 3)
      await r.pass(2 * MINUTE)
      assert.equal(r.show(id).monitorError, undefined)
    })

    it('reads what follows its own mark, whatever root’s shell prints as it starts', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      for (const greeting of [
        'ready\n',
        'two\nlines\n\n',
        'no line end',
        'a banner\n'.repeat(1000),
        'x'.repeat(60_000),
      ]) {
        monitor.greeting = greeting
        monitor.version = ''
        const installs = monitor.installs.length
        await r.pass(2 * MINUTE)
        await r.pass(2 * MINUTE)
        await r.pass(2 * MINUTE)
        assert.equal(
          monitor.installs.length,
          installs + 1,
          greeting.slice(0, 20),
        )
        assert.equal(r.show(id).monitorError, undefined, greeting.slice(0, 20))
        assert.equal(r.show(id).monitor?.at, r.clock.now, greeting.slice(0, 20))
      }
      const at = r.clock.now
      const heard: number[] = []
      const { run: runs } = r.machines
      r.machines.run = async (...given): ReturnType<typeof runs> => {
        const ran = await runs.apply(r.machines, given)
        if (ran !== 'gave-up') heard.push(ran.stdout.length)
        return ran
      }
      const installs = monitor.installs.length
      for (const [greeting, answer, why] of [
        ['', 'x'.repeat(4097), 'the monitor’s answer is over 4 KB'],
        [
          'x'.repeat(5000),
          'x'.repeat(5000),
          'the monitor’s answer is over 4 KB',
        ],
        ['', 'x'.repeat(1_000_000), 'the monitor’s answer is over 4 KB'],
        ['x'.repeat(1_000_000), undefined, 'the machine printed over 64 KB'],
      ] as const) {
        monitor.greeting = greeting
        monitor.answer = answer
        await r.pass(2 * MINUTE)
        assert.equal(r.show(id).monitorError, why)
        assert.equal(r.show(id).monitor?.at, at)
      }
      assert.equal(heard.length, 4)
      assert(
        heard.every((length) => length <= 64 * 1024),
        `kept ${heard.join(', ')}`,
      )
      assert.equal(monitor.installs.length, installs)
      monitor.greeting = ''
      monitor.answer = undefined
      await r.pass(2 * MINUTE)
      assert.equal(r.show(id).monitorError, undefined)
    })

    it('logs in once: its connection is kept, and made again when the machine ends it', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      const fake = r.fake(id)
      const before = fake.connections
      for (let n = 0; n < 5; n++) await r.pass(2 * MINUTE)
      assert.equal(fake.connections - before, 1)
      assert.equal(r.relay.trafficAt(id), undefined, 'its bytes are no use')
      r.machines.hold(id, 'snapshotting')
      assert.equal(r.onward.has(id), false)
      await r.machines.resume(id, 'ready', { waitSsh: true })
      const resumed = fake.connections
      const reads = monitor.reads
      for (let n = 0; n < 3; n++) await r.pass(2 * MINUTE)
      assert.equal(fake.connections - resumed, 1)
      assert.equal(monitor.reads, reads + 3)
      await r.machines.destroy(r.owner.actor, id)
      assert.equal(r.onward.has(id), false)
    })

    it('logs in once to a VM whose monitor cannot be installed or read, and says why', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      const fake = r.fake(id)
      const before = fake.connections
      monitor.installFails = 'the machine does not run systemd'
      const why = `the monitor could not be installed: ${monitor.installFails}`
      for (let n = 0; n < 8; n++) {
        await r.pass(2 * MINUTE)
        assert.equal(r.show(id).monitorError, why)
      }
      assert.equal(monitor.reads, 8)
      assert.equal(monitor.installs.length, 2)
      monitor.answer = `${MONITOR_VERSION}\n900\n{\n`
      for (let n = 0; n < 3; n++) {
        await r.pass(2 * MINUTE)
        assert.equal(
          r.show(id).monitorError,
          'the monitor’s reading is not JSON',
        )
      }
      monitor.answer = undefined
      assert.equal(fake.connections - before, 1)

      r.machines.hold(id, 'snapshotting')
      assert.equal(r.onward.has(id), false)
      await r.until(() => fake.open === 0, 'closed by the hold')
      await r.machines.resume(id, 'ready', { waitSsh: true })
      const resumed = fake.connections
      for (let n = 0; n < 3; n++) await r.pass(2 * MINUTE)
      assert.equal(r.show(id).monitorError, why)
      assert.equal(fake.connections - resumed, 1)
      await r.machines.destroy(r.owner.actor, id)
      assert.equal(r.onward.has(id), false)
      await r.until(() => fake.open === 0, 'closed by the destroy')

      const other = await r.vm()
      other.monitor.installFails = monitor.installFails
      for (let n = 0; n < 2; n++) await r.pass(2 * MINUTE)
      assert.equal(r.onward.has(other.id), true)
      r.fake(other.id).rekey()
      const cert = await r.cert(r.owner.actor, other.id)
      await run(await r.client(other.id, cert), 'echo hi').catch(
        () => undefined,
      )
      await r.until(() => r.state(other.id) === 'destroyed', 'the end')
      assert.equal(r.show(other.id).reason, 'host-key-mismatch')
      assert.equal(r.onward.has(other.id), false)
      await r.until(() => r.fake(other.id).open === 0, 'closed by the new key')
    })

    it('keeps its connection apart from the sessions’, which log in anew once the last has ended', async () => {
      const r = rig({ timeoutMs: 2000 })
      const { id, monitor } = await r.vm()
      await r.pass()
      const fake = r.fake(id)
      const before = fake.connections
      assert.equal(fake.open, 1)
      const cert = await r.cert(r.owner.actor, id)
      const first = await r.client(id, cert)
      const second = await r.client(id, cert)
      await run(first, 'echo hi')
      await run(second, 'echo hi')
      assert.equal(fake.connections - before, 1, 'two that overlap share one')
      const used = r.relay.trafficAt(id)
      // A visit meanwhile leaves them be, and so does one that gets no
      // answer, after which the monitor alone logs in again.
      await r.pass(2 * MINUTE)
      assert.equal(fake.connections - before, 1)
      monitor.waits = new Promise(() => undefined)
      await r.pass(2 * MINUTE)
      assert.notEqual(r.show(id).monitorError, undefined)
      monitor.waits = undefined
      await r.pass(2 * MINUTE)
      assert.equal(fake.connections - before, 2)
      assert.equal(r.relay.trafficAt(id), used)
      first.end()
      await r.until(() => r.records.ends.length === 1, 'the first end')
      assert.equal((await run(second, 'echo still')).stdout, 'still\n')
      second.end()
      await r.until(() => fake.open === 1, 'the sessions’ connection closed')
      const third = await r.client(id, cert)
      await run(third, 'echo hi')
      assert.equal(fake.connections - before, 3, 'a login of its own')
      const reads = monitor.reads
      await r.pass(2 * MINUTE)
      assert.equal(monitor.reads, reads + 1)
      assert.equal(fake.connections - before, 3, 'the monitor’s is as it was')
    })

    it('gives no session a kept connection the VM dropped without closing', async () => {
      const r = rig()
      const { id } = await r.vm()
      await r.pass()
      const fake = r.fake(id)
      assert.equal(fake.open, 1)
      fake.freeze()
      const client = await r.client(id, await r.cert(r.owner.actor, id))
      assert.equal((await run(client, 'echo back')).stdout, 'back\n')
    })

    it('a hold, a destroy and a changed host key end its connection and the sessions’', async () => {
      const r = rig()
      const both = async (): Promise<string> => {
        const { id } = await r.vm()
        await r.pass()
        await run(
          await r.client(id, await r.cert(r.owner.actor, id)),
          'echo hi',
        )
        assert.equal(r.fake(id).open, 2)
        return id
      }
      const held = await both()
      r.machines.hold(held, 'snapshotting')
      assert.equal(r.onward.has(held), false)
      await r.until(() => r.fake(held).open === 0, 'both closed')
      const destroyed = await both()
      await r.machines.destroy(r.owner.actor, destroyed)
      assert.equal(r.onward.has(destroyed), false)

      const { id } = await r.vm()
      await r.pass()
      assert.equal(r.onward.has(id), true)
      r.fake(id).rekey()
      const client = await r.client(id, await r.cert(r.owner.actor, id))
      await run(client, 'echo hi').catch(() => undefined)
      await r.until(() => r.state(id) === 'destroyed', 'the end')
      assert.equal(r.show(id).reason, 'host-key-mismatch')
      assert.equal(r.onward.has(id), false)
    })

    it('tries a failed install again after 10 minutes, saying why, and the machine stays ready', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      monitor.installFails = 'mkdir: busy\nRead-only file system\u001b[0m\n'
      await r.pass()
      const why = 'the monitor could not be installed: Read-only file system[0m'
      assert.equal(r.show(id).monitorError, why)
      for (let n = 0; n < 4; n++) await r.pass(2 * MINUTE)
      assert.equal(monitor.installs.length, 1)
      assert.equal(r.show(id).monitorError, why)
      monitor.installFails = ''
      await r.pass(2 * MINUTE)
      assert.equal(monitor.installs.length, 2)
      assert.equal(
        r.show(id).monitorError,
        'the monitor could not be installed: exit 1',
      )
      assert.equal(r.show(id).state, 'ready')
      monitor.installFails = undefined
      await r.pass(10 * MINUTE)
      await r.pass(2 * MINUTE)
      assert.equal(r.show(id).monitorError, undefined)
      assert.notEqual(r.show(id).monitor, undefined)
    })

    it('does not install over and over a monitor that writes nothing', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      await r.pass()
      monitor.answer = `${MONITOR_VERSION}\n900\n\n`
      for (let n = 0; n < 4; n++) await r.pass(2 * MINUTE)
      assert.equal(monitor.installs.length, 1)
      assert.equal(
        r.show(id).monitorError,
        'the monitor was installed and has written no reading',
      )
      await r.pass(2 * MINUTE)
      assert.equal(monitor.installs.length, 2)
    })
  })

  describe('U3 collecting', () => {
    it('reads only ready and init-failed Linux machines', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      for (const state of [
        'creating',
        'initializing',
        'snapshotting',
        'restoring',
        'destroying',
        'destroyed',
      ]) {
        r.set(id, { state })
        await r.pass()
        assert.equal(monitor.reads, 0, state)
      }
      r.set(id, { state: 'ready', os: 'macos' })
      await r.pass()
      assert.equal(monitor.reads, 0, 'macos')
      r.set(id, { state: 'init-failed', os: 'ubuntu' })
      await r.pass()
      assert.equal(monitor.reads, 1)
    })

    it('reads 40 machines 8 at a time; one that never answers holds only its own place', async () => {
      const r = rig({ timeoutMs: 4000 })
      const first = await r.vm()
      const { db } = r.database
      const row = db
        .prepare('SELECT * FROM test_machines WHERE id=?')
        .get(first.id) as Record<string, string | number | null>
      const names = Object.keys(row)
      const insert = db.prepare(
        `INSERT INTO test_machines(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`,
      )
      for (let n = 1; n < 40; n++)
        insert.run(
          ...names.map((name) => (name === 'id' ? `tm-copy${n}` : row[name]!)),
        )
      // Every row reaches the one machine; the counts are the runner's.
      let now = 0
      let most = 0
      const seen: string[] = []
      const { run } = r.machines
      r.machines.run = async (id, ...rest): ReturnType<typeof run> => {
        seen.push(id)
        most = Math.max(most, ++now)
        try {
          if (id === 'tm-copy3') await delay(1500)
          return await run.call(r.machines, id, ...rest)
        } finally {
          now--
        }
      }
      const sql: string[] = []
      const { prepare } = db
      db.prepare = ((text: string) => {
        sql.push(text)
        return prepare.call(db, text)
      }) as typeof db.prepare
      const pass = r.monitors.tick()
      assert.equal(r.monitors.tick(), pass, 'one still going is not doubled')
      await delay(1200)
      assert.equal(seen.length, 40, 'the others went on past the slow one')
      await pass
      db.prepare = prepare
      assert.equal(most, 8)
      const lists = sql.filter((text) => text.includes('state IN'))
      assert.equal(lists.length, 1)
      assert(
        sql.every((text) => !text.includes('*')),
        'no script is read',
      )
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${lists[0]}`).all()
      assert.match(JSON.stringify(plan), /test_machines_state/)
    })

    it('ends a read that gets no answer in its time, and the machine lives', async () => {
      const r = rig({ timeoutMs: 300 })
      const { id, monitor } = await r.vm()
      monitor.waits = new Promise(() => undefined)
      const began = Date.now()
      await r.pass()
      assert(Date.now() - began < 5000)
      assert.match(
        r.show(id).monitorError ?? '',
        /^the machine(’s answer did not end| did not answer in 0.3 s)$/,
      )
      assert.equal(r.show(id).state, 'ready')
      // One that takes no connection at all.
      await r.until(() => !r.onward.has(id), 'the connection closed')
      r.fake(id).mute = true
      await r.pass()
      assert.equal(
        r.show(id).monitorError,
        'the machine did not answer in 0.3 s',
      )
    })

    it('ends its reads when the master stops, and starts no other', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      monitor.waits = new Promise(() => undefined)
      const pass = r.monitors.tick()
      await r.until(() => monitor.reads === 1, 'the read')
      await r.monitors.stop()
      await pass
      assert.equal(r.show(id).monitorError, undefined)
      await r.monitors.tick()
      assert.equal(monitor.reads, 1)
    })

    it('a changed host key is an error of the reading; a sync on such a machine destroys it', async () => {
      const r = rig()
      const { id } = await r.vm()
      r.fake(id).rekey()
      await r.pass()
      assert.equal(
        r.show(id).monitorError,
        'the host key never matched the pinned key',
      )
      assert.equal(r.show(id).state, 'ready')
      assert.equal(await r.machines.sync(id), false)
      await r.machines.settled(id)
      assert.equal(r.show(id).state, 'destroyed')
      assert.equal(r.show(id).reason, 'host-key-mismatch')
    })

    it('drops what a read met when a hold closed its connection', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      monitor.waits = new Promise(() => undefined)
      const pass = r.monitors.tick()
      await r.until(() => monitor.reads === 1, 'the read')
      const prior = r.machines.hold(id, 'snapshotting')
      await r.machines.resume(id, prior, { waitSsh: false })
      await pass
      assert.equal(r.show(id).monitorError, undefined)
      monitor.waits = undefined
      await r.pass()
      assert.equal(r.show(id).monitorError, undefined)
      assert.equal(monitor.installs.length, 1)
    })

    it('forgets a machine that is destroyed, one being read too', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      await r.pass()
      await r.pass(2 * MINUTE)
      assert.notEqual(r.show(id).monitor, undefined)
      monitor.waits = new Promise(() => undefined)
      const pass = r.monitors.tick()
      await r.until(() => monitor.reads === 3, 'the read')
      await r.machines.destroy(r.owner.actor, id)
      await pass
      const gone = (): unknown => {
        const row = r.machines.row(id)!
        return [r.monitors.answers()(row), row.expires_at]
      }
      const want = [
        { expiresAt: r.machines.row(id)!.expires_at },
        r.machines.row(id)!.expires_at,
      ]
      assert.deepEqual(gone(), want)
      await r.pass()
      assert.deepEqual(gone(), want)
    })

    it('reads at its start and then every tick, and logs a pass that cannot run', async () => {
      const r = rig({ tickMs: 20 })
      const { monitor } = await r.vm()
      r.monitors.start()
      await r.until(() => monitor.reads >= 3, 'three passes')
      const { db } = r.database
      const { prepare } = db
      db.prepare = (): never => {
        throw new Error('the disk is full')
      }
      await r.until(
        () =>
          r.logs.includes(
            "The test machines' monitors could not be read: the disk is full",
          ),
        'the log',
      )
      db.prepare = prepare
      const { reads } = monitor
      await r.until(() => monitor.reads > reads, 'the next pass')
    })
  })

  describe('U4 figures', () => {
    for (const cores of [4, 16])
      it(`averages CPU and bandwidth between two readings on ${cores} cores`, async () => {
        const r = rig()
        const { id, monitor } = await r.vm()
        monitor.version = MONITOR_VERSION
        Object.assign(monitor.reading, {
          cores,
          busySeconds: 1000,
          sentBytes: 1_000_000,
          receivedBytes: 2_000_000,
          load: [1.5, 1, 0.5],
        })
        await r.pass()
        const first = r.show(id).monitor!
        assert.equal(first.cpuPercent, undefined)
        assert.equal(first.sentKbps, undefined)
        assert.equal(first.receivedKbps, undefined)
        assert.deepEqual(first.load, [1.5, 1, 0.5])
        // 120 s: a quarter of the machine, 30 KB out and 1.5 MB in.
        monitor.reading.busySeconds += (120 * cores) / 4
        monitor.reading.sentBytes += 30_000
        monitor.reading.receivedBytes += 1_500_000
        await r.pass(2 * MINUTE)
        assert.deepEqual(r.show(id).monitor, {
          at: r.clock.now,
          cpuPercent: 25,
          cpuPeakPercent: 0.2,
          load: [1.5, 1, 0.5],
          memoryUsedBytes: 300_000_000,
          memoryTotalBytes: 2_000_000_000,
          diskUsedBytes: 5_000_000_000,
          diskTotalBytes: 50_000_000_000,
          receivedKbps: 100,
          sentKbps: 2,
        })
      })

    it('has neither after a reboot or a counter that went back', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      monitor.version = MONITOR_VERSION
      const figures = (): Array<number | undefined> => {
        const { cpuPercent, sentKbps } = r.show(id).monitor!
        return [cpuPercent, sentKbps]
      }
      monitor.reading.busySeconds = 50
      monitor.reading.sentBytes = 5000
      await r.pass()
      await r.pass(2 * MINUTE)
      assert.deepEqual(figures(), [0, 0])
      monitor.reading.boot = 'b1'
      await r.pass(2 * MINUTE)
      assert.deepEqual(figures(), [undefined, undefined])
      await r.pass(2 * MINUTE)
      assert.deepEqual(figures(), [0, 0])
      for (const name of ['busySeconds', 'sentBytes'] as const) {
        monitor.reading[name] -= 10
        await r.pass(2 * MINUTE)
        assert.deepEqual(figures(), [undefined, undefined], name)
        await r.pass(2 * MINUTE)
        assert.deepEqual(figures(), [0, 0], name)
      }
    })

    it('adds nothing for a reading it has, and takes bandwidth over 100 seconds or more', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      monitor.version = MONITOR_VERSION
      await r.pass()
      monitor.reading.sentBytes += 15_000
      await r.pass(2 * MINUTE)
      const before = r.show(id).monitor
      assert.equal(before?.sentKbps, 1)
      monitor.stoppedAt = monitor.uptime()
      await r.pass(20_000)
      assert.deepEqual(r.show(id).monitor, before)
      monitor.stoppedAt = undefined
      // The visit's own 6 KB, 30 s after the last reading: over 150 s, not 30.
      monitor.reading.sentBytes += 6000
      await r.pass(10_000)
      assert.equal(r.show(id).monitor?.sentKbps, 1.12)
      assert.equal(r.show(id).monitor?.cpuPercent, 0)
    })

    it('has none from before a hold, nor its error, until the first reading after it', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      monitor.version = MONITOR_VERSION
      await r.pass()
      await r.pass(2 * MINUTE)
      assert.notEqual(r.show(id).monitor?.cpuPercent, undefined)
      const none = (): void => {
        const { monitor: figures, monitorError } = r.show(id)
        assert.deepEqual([figures, monitorError], [undefined, undefined])
      }
      r.machines.hold(id, 'restoring')
      none()
      await r.machines.resume(id, 'ready', { waitSsh: true })
      none()
      monitor.reading.diskUsedBytes = 1_000_000_000
      await r.pass(MINUTE)
      assert.equal(r.show(id).monitor?.diskUsedBytes, 1_000_000_000)
      assert.equal(r.show(id).monitor?.cpuPercent, undefined)
      monitor.answer = `${MONITOR_VERSION}\n900\n{\n`
      await r.pass(2 * MINUTE)
      assert.notEqual(r.show(id).monitorError, undefined)
      r.machines.hold(id, 'snapshotting')
      none()
      await r.machines.resume(id, 'ready', { waitSsh: true })
      none()
    })

    it('U2 has its last hour: a point a reading, none twice, and none from before a hold or once destroyed', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      monitor.version = MONITOR_VERSION
      assert.deepEqual(r.monitors.history(id), [])
      await r.pass()
      monitor.reading.sentBytes += 30_000
      await r.pass(2 * MINUTE)
      const hour = [
        [120, null, 15, null, null],
        [0, 0, 15, 0, 2],
      ]
      assert.deepEqual(r.monitors.history(id), hour)
      // The monitor has written no other since.
      monitor.stoppedAt = monitor.uptime()
      await r.pass(20_000)
      assert.deepEqual(
        r.monitors.history(id).map(([age]) => age),
        [140, 20],
      )
      monitor.stoppedAt = undefined
      r.machines.hold(id, 'restoring')
      assert.deepEqual(r.monitors.history(id), [])
      await r.machines.resume(id, 'ready', { waitSsh: true })
      await r.pass(2 * MINUTE)
      assert.deepEqual(r.monitors.history(id), [[0, null, 15, null, null]])
      await r.machines.destroy(r.owner.actor, id)
      assert.deepEqual(r.monitors.history(id), [])
    })

    it('says when the VM wrote the reading, not when it was fetched', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      monitor.version = MONITOR_VERSION
      monitor.stoppedAt = monitor.uptime() - 25
      await r.pass()
      assert.equal(r.show(id).monitor?.at, r.clock.now - 25_000)
    })

    it('keeps no reading older than the one a day’s window needs', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      monitor.version = MONITOR_VERSION
      const began = r.clock.now
      for (const at of [0, 1, 700, 1441, 1442])
        await r.pass(began + at * MINUTE - r.clock.now)
      const { samples } = (
        r.monitors as unknown as {
          machines: Map<string, { samples: Array<{ at: number }> }>
        }
      ).machines.get(id)!
      assert.deepEqual(
        samples.map((sample) => (sample.at - began) / MINUTE),
        [1, 700, 1441, 1442],
      )
      assert(samples[0]!.at <= r.clock.now - HISTORY_MS)
    })

    it('refuses an answer it cannot trust, and keeps none of its numbers', async () => {
      const r = rig()
      const { id, monitor } = await r.vm()
      const good = {
        ...monitor.reading,
        uptime: 100,
      } as Record<string, unknown>
      const answer = (line: string, uptime = '100'): string =>
        `${MONITOR_VERSION}\n${uptime}\n${line}\n`
      const json = (fields: Record<string, unknown>): string =>
        answer(JSON.stringify({ ...good, ...fields }))
      for (const [bad, why] of [
        ['x'.repeat(5000), /over 4 KB/],
        [answer('{'), /is not JSON/],
        [answer('null'), /has no boot/],
        [answer('[]'), /has no boot/],
        [json({ boot: 7 }), /has no boot/],
        [json({ load: [1, 2] }), /has no load/],
        [json({ load: [1, 2, -1] }), /has no load/],
        [
          answer(JSON.stringify(good).replace('"cores":1', '"cores":NaN')),
          /is not JSON/,
        ],
        [
          answer(JSON.stringify(good).replace('"cores":1', '"cores":1e999')),
          /has no cores/,
        ],
        [json({ cores: 0 }), /has no cores/],
        [json({ sentBytes: -1 }), /has no sentBytes/],
        [json({ busySeconds: '5' }), /has no busySeconds/],
        [json({ memoryUsedBytes: undefined }), /has no memoryUsedBytes/],
        [answer(JSON.stringify(good), 'soon'), /gave no uptime/],
        [answer(JSON.stringify(good), ''), /gave no uptime/],
      ] as const) {
        monitor.answer = bad
        await r.pass(2 * MINUTE)
        assert.match(r.show(id).monitorError ?? '', why, bad.slice(0, 80))
        assert.equal(r.show(id).monitor, undefined, bad.slice(0, 80))
      }
      assert.equal(monitor.installs.length, 0)
      assert.equal(parseReading(JSON.stringify(good)).uptime, 100)
    })
  })

  describe('U9 retiring', () => {
    const IDLE =
      'idle: 30 minutes with no SSH traffic, CPU below 0.5% and outbound below 2 kbps'

    it('destroys an idle machine once, with its reason and its silent open session', async () => {
      const r = rig()
      const { id } = await r.tester()
      r.clock.now += MINUTE
      const client = await r.client(id, await r.cert(r.owner.actor, id))
      const ended = once(client, 'close')
      await r.minutes(30)
      await r.reap()
      assert.equal(r.state(id), 'ready')
      const { idleSince, idleEndsAt } = r.show(id)
      assert.equal(idleEndsAt, idleSince! + 30 * MINUTE)
      await r.minutes(2)
      await r.reap()
      await r.reap()
      await ended
      await r.until(() => r.state(id) === 'destroyed', 'the end')
      assert.deepEqual(r.end(id), [IDLE, ['reaper idle']])
      const gone = r.show(id)
      assert.equal(gone.idleSince ?? gone.idleEndsAt, undefined)
      assert.equal(gone.monitor, undefined)
    })

    it('destroys an init-failed one too, and says a pool’s own settings', async () => {
      const r = rig()
      const { id } = await r.tester({
        testerIdleMinutes: 10,
        testerCpuPercent: 1.5,
        testerSentKbps: 9,
      })
      r.set(id, { state: 'init-failed' })
      await r.minutes(10)
      await r.reap()
      assert.deepEqual(r.end(id), [
        'idle: 10 minutes with no SSH traffic, CPU below 1.5% and outbound below 9 kbps',
        ['reaper idle'],
      ])
    })

    it('leaves a machine with no pool, a pool that is gone, macOS, no recent reading, or that is held', async () => {
      const r = rig()
      const none = await r.tester()
      r.set(none.id, { pool: null })
      const gone = await r.tester()
      r.set(gone.id, { pool: 'removed' })
      const mac = await r.tester({}, 'macs')
      r.set(mac.id, { os: 'macos' })
      const held = await r.tester()
      await r.minutes(40)
      assert.equal(r.show(none.id).idleEndsAt, undefined)
      assert.equal(
        r.show(none.id).idleSince,
        r.clock.now - 40 * MINUTE,
        'longer than the 30 minutes it is judged over',
      )
      r.machines.hold(held.id, 'snapshotting')
      const old = await r.tester()
      await r.minutes(30)
      r.clock.now += 5 * MINUTE + 1
      assert.equal(r.show(old.id).idleSince, undefined)
      await r.reap()
      for (const { id } of [none, gone, mac, old])
        assert.equal(r.state(id), 'ready')
      assert.equal(r.state(held.id), 'snapshotting')
      // The time starts again with the hold's end.
      await r.machines.resume(held.id, 'ready', { waitSsh: true })
      await r.pass()
      await r.minutes(28)
      assert.equal(r.show(held.id).idleEndsAt, r.clock.now + 2 * MINUTE)
    })

    it('judges a fresh reading: one that fails, shows work, or meets a change keeps the machine', async () => {
      const r = rig()
      const cases: Array<
        [string, (id: string, m: FakeMonitor) => void | Promise<void>]
      > = [
        [
          'SSH traffic',
          async (id): Promise<void> => {
            await r.client(id, await r.cert(r.owner.actor, id))
          },
        ],
        [
          'a keep',
          (id): void => {
            r.machines.keep(r.owner.actor, id)
          },
        ],
        [
          'a hold',
          (id): void => {
            r.machines.hold(id, 'restoring')
          },
        ],
        [
          'a raised idle time',
          (id): void => {
            r.pools.set(id, {
              ...r.pools.get('testers'),
              testerIdleMinutes: 60,
            })
            r.set(id, { pool: id })
          },
        ],
        [
          'a pool that lost its label',
          (id): void => {
            r.set(id, { pool: 'unlabelled' })
          },
        ],
        [
          'a snapshot asked for',
          (id): void => {
            r.database.db
              .prepare(
                `INSERT INTO test_snapshots(id,name,machine,creator,provider,account,provider_name,os,version,arch,size,region,mode,state,created_at,expires_at)
               VALUES(?,?,?,'x','x','x','x','ubuntu','24.04','x64','x','x','live','creating',0,0)`,
              )
              .run(`ts-${id}`, id, id)
          },
        ],
        // Both are in the fresh reading itself.
        ['work', (): void => undefined],
        ['a reading that fails', (): void => undefined],
      ]
      const vms: Array<Awaited<ReturnType<typeof r.tester>>> = []
      while (vms.length < cases.length) vms.push(await r.tester())
      await r.minutes(32)
      const doors: Array<() => void> = []
      const reads = vms.map(({ monitor }) => {
        monitor.waits = new Promise<void>((resolve) => doors.push(resolve))
        return monitor.reads
      })
      r.clock.now += 30_000
      vms.at(-2)!.monitor.reading.busySeconds += 20
      vms.at(-1)!.monitor.answer = 'nonsense'
      await r.reaper.tick()
      await r.until(
        () => vms.every(({ monitor }, n) => monitor.reads > reads[n]!),
        'the fresh readings',
      )
      for (const [n, [, act]] of cases.entries())
        await act(vms[n]!.id, vms[n]!.monitor)
      for (const open of doors) open()
      await r.settled()
      for (const [n, [what]] of cases.entries())
        assert.match(r.state(vms[n]!.id), /^(ready|restoring)$/, what)
    })

    it('destroys a machine at its pool’s hours, busy, unreadable and macOS ones too, and a held one after its hold', async () => {
      const r = rig()
      const busy = await r.tester()
      const mac = await r.tester()
      r.set(mac.id, { os: 'macos' })
      const deaf = await r.tester()
      deaf.monitor.answer = 'nonsense'
      const failed = await r.tester()
      r.set(failed.id, { state: 'init-failed', ready_at: null })
      const held = await r.tester()
      const making = await r.tester({ testerMaxHours: 1 }, 'hour')
      r.set(making.id, { state: 'initializing', ready_at: null })
      const all = [busy, mac, deaf, failed, held]
      const from = r.clock.now
      assert.equal(r.show(busy.id).expiresAt, from + 8 * 60 * MINUTE)
      r.clock.now += 8 * 60 * MINUTE - 1
      await r.reap()
      for (const { id } of all)
        assert.match(r.state(id), /^(ready|init-failed)$/)
      r.machines.hold(held.id, 'snapshotting')
      r.clock.now += 1
      await r.reap()
      for (const { id } of all.slice(0, -1))
        assert.deepEqual(r.end(id), ['hours: up for 8 hours', ['reaper hours']])
      assert.equal(r.state(held.id), 'snapshotting')
      assert.equal(r.state(making.id), 'initializing')
      r.set(held.id, { state: 'ready' })
      r.set(making.id, { state: 'ready', ready_at: from })
      await r.reap()
      assert.equal(r.end(held.id)[0], 'hours: up for 8 hours')
      assert.equal(r.end(making.id)[0], 'hours: up for 1 hour')
    })

    it('ends a machine up for its hours only once a snapshot in progress has ended', async () => {
      const r = rig()
      const snapshot = (id: string): void =>
        void r.database.db
          .prepare(
            `INSERT INTO test_snapshots(id,name,machine,creator,provider,account,provider_name,os,version,arch,size,region,mode,state,created_at,expires_at)
             VALUES(?,?,?,'x','x','x','x','ubuntu','24.04','x64','x','x','live','creating',0,0)`,
          )
          .run(`ts-${id}`, id, id)
      const live = await r.tester()
      const raced = await r.tester()
      const other = await r.tester()
      for (const { monitor } of [live, raced, other])
        monitor.answer = 'nonsense'
      snapshot(live.id)
      r.clock.now += 8 * 60 * MINUTE
      const hours = r.monitors.reapSources()[1]!
      assert.deepEqual(
        [...(await hours.due(r.clock.now))].sort(),
        [raced.id, other.id].sort(),
      )
      // One begun after the list was made.
      snapshot(raced.id)
      await hours.reap(raced.id)
      await r.reap()
      assert.equal(r.state(live.id), 'ready')
      assert.equal(r.state(raced.id), 'ready')
      assert.equal(r.end(other.id)[0], 'hours: up for 8 hours')
      r.database.db.exec("UPDATE test_snapshots SET state='available'")
      await r.reap()
      for (const { id } of [live, raced])
        assert.equal(r.end(id)[0], 'hours: up for 8 hours')
    })

    it('answers the stored end of a machine that is over, whatever its pool’s hours are now', async () => {
      const r = rig()
      const { id } = await r.tester()
      const stored = r.machines.row(id)!.expires_at
      const ends = r.clock.now + 8 * 60 * MINUTE
      for (const state of [
        'ready',
        'init-failed',
        'snapshotting',
        'restoring',
      ]) {
        r.set(id, { state })
        assert.equal(r.show(id).expiresAt, ends, state)
      }
      for (const state of ['destroying', 'destroyed']) {
        r.set(id, { state })
        assert.equal(r.show(id).expiresAt, stored, state)
      }
      // One whose init script failed never became ready.
      const { created_at: made } = r.machines.row(id)!
      r.set(id, { state: 'init-failed', ready_at: null })
      assert.equal(r.show(id).expiresAt, made + 8 * 60 * MINUTE)
      r.set(id, { state: 'destroyed' })
      assert.equal(r.show(id).expiresAt, stored)
    })

    it('goes on past a destroy that fails, and a TTL that ends first still ends a machine', async () => {
      const r = rig()
      const one = await r.tester()
      const two = await r.tester()
      const short = await r.tester()
      r.set(short.id, { expires_at: r.clock.now + 5 * MINUTE })
      const hours = [await r.tester({}, 'day'), await r.tester({}, 'day')]
      const { destroy } = r.machines
      const fails = new Set([one.id, hours[0]!.id])
      r.machines.destroy = async (
        actor,
        id,
        reason,
      ): ReturnType<typeof destroy> => {
        if (fails.has(id)) throw new Error('disk is full')
        return await destroy.call(r.machines, actor, id, reason)
      }
      for (const { monitor } of hours) monitor.answer = 'nonsense'
      await r.minutes(6)
      await r.reap()
      assert.deepEqual(r.end(short.id), ['ttl', ['reaper ttl']])
      await r.minutes(26)
      await r.reap()
      assert.equal(r.state(one.id), 'ready')
      assert.equal(r.end(two.id)[0], IDLE)
      assert(
        r.logs.includes(
          `Idle test machine ${one.id} could not be retired: disk is full`,
        ),
      )
      r.clock.now += 8 * 60 * MINUTE
      await r.reap()
      assert.equal(r.state(hours[0]!.id), 'ready')
      assert.equal(r.end(hours[1]!.id)[0], 'hours: up for 8 hours')
    })

    it('holds nothing up while ten machines’ fresh readings hang, one attempt each', async () => {
      const r = rig({ timeoutMs: 1500 })
      const vms: Array<Awaited<ReturnType<typeof r.tester>>> = []
      for (let n = 0; n < 10; n++) vms.push(await r.tester())
      const other = await r.tester()
      await r.minutes(32)
      const reads = vms.map(({ monitor }) => {
        monitor.waits = new Promise<void>(() => undefined)
        return monitor.reads
      })
      r.set(other.id, { expires_at: r.clock.now })
      const began = Date.now()
      await r.reaper.tick()
      await r.reaper.tick()
      assert(Date.now() - began < 1400, 'the ticks did not wait')
      assert.notEqual(r.state(other.id), 'ready')
      await r.settled()
      assert.deepEqual(
        vms.map(({ monitor }, n) => monitor.reads - reads[n]!),
        vms.map(() => 1),
      )
      for (const { id } of vms) assert.equal(r.state(id), 'ready')
    })

    it('starts no fresh reading once the master stops', async () => {
      const r = rig()
      const { id } = await r.tester()
      await r.minutes(32)
      const [idle] = r.monitors.reapSources()
      await r.monitors.stop()
      await idle!.reap(id)
      await r.settled()
      assert.equal(r.state(id), 'ready')
    })

    it('lists what is due in as many statements for 40 machines as for one', async () => {
      const r = rig()
      const { id } = await r.tester()
      const names = Object.keys(
        r.database.db
          .prepare('SELECT * FROM test_machines WHERE id=?')
          .get(id)!,
      )
      const count = async (): Promise<number[]> => {
        const { db } = r.database
        const { prepare } = db
        const counts = []
        for (const source of r.monitors.reapSources()) {
          let statements = 0
          db.prepare = (sql: string): ReturnType<typeof prepare> => {
            statements++
            assert(!sql.includes('init_script'))
            return prepare.call(db, sql)
          }
          await source.due(r.clock.now)
          counts.push(statements)
        }
        db.prepare = prepare
        return counts
      }
      assert.deepEqual(await count(), [1, 1])
      for (let n = 0; n < 40; n++)
        r.database.db
          .prepare(
            `INSERT INTO test_machines(${names.join(',')}) SELECT ${names
              .map((name) => (name === 'id' ? "'copy-'||?" : name))
              .join(',')} FROM test_machines WHERE id=?`,
          )
          .run(n, id)
      assert.deepEqual(await count(), [1, 1])
    })
  })
})
