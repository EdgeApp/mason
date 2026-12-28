import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, it } from 'mocha'
import { asTestMachine } from '../../shared/api/testMachines.js'
import type { FakeMonitor } from '../../test/fakeMachine.js'
import { RelayRig, type RigKey } from '../../test/relayRig.js'
import { INSTALL_SCRIPT, MONITOR_VERSION } from './monitorScript.js'
import {
  HISTORY_MS,
  MachineMonitors,
  parseReading,
  type MachineMonitorsOptions,
} from './monitors.js'

const MINUTE = 60_000

/** The relay rig, with its machines' monitors; every VM's uptime follows the rig's clock. */
class MonitorRig extends RelayRig {
  readonly monitors: MachineMonitors
  readonly owner: RigKey
  private readonly born = this.clock.now - 500_000

  constructor(options: Partial<MachineMonitorsOptions> = {}) {
    super()
    this.owner = this.key('manager', ['testMachines.lease'])
    this.monitors = new MachineMonitors({
      database: this.database,
      machines: this.machines,
      log: (line): void => {
        this.logs.push(line)
      },
      ...options,
    })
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

  show(id: string): ReturnType<typeof asTestMachine> {
    return asTestMachine(
      JSON.parse(JSON.stringify(this.machines.get(this.owner.actor, id))),
    )
  }

  set(id: string, fields: Record<string, string>): void {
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
      assert.deepEqual(r.monitors.answer(id), {})
      await r.pass()
      assert.deepEqual(r.monitors.answer(id), {})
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
})
