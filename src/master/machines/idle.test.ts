import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import {
  idleStart,
  rateBase,
  type IdleInput,
  type IdleLimits,
  type MonitorSample,
} from './idle.js'

const SECOND = 1000
const MINUTE = 60 * SECOND
const START = Date.UTC(2026, 11, 28, 12)

/** What a machine does until its next reading: `cpu` in percent of it, the rates in kbps. */
interface Use {
  cpu?: number
  sent?: number
  received?: number
}

/** A machine's readings, made one at a time, and its pool's limits. */
class History {
  readonly samples: MonitorSample[] = []
  now = START
  limits: IdleLimits = { minutes: 30, cpuPercent: 0.5, sentKbps: 2 }
  event: number | undefined
  last: number | undefined
  private uptime = 1000
  private busy = 40
  private received = 5_000_000
  private sent = 1_000_000

  constructor(readonly cores = 1) {
    this.read()
  }

  private read(): void {
    this.samples.push({
      at: this.now,
      uptime: this.uptime,
      busySeconds: this.busy,
      receivedBytes: this.received,
      sentBytes: this.sent,
    })
  }

  /** Time passes, and a reading ends it. */
  after(ms: number, use: Use = {}): this {
    const seconds = ms / SECOND
    this.now += ms
    this.uptime += seconds
    this.busy += (seconds * this.cores * (use.cpu ?? 0.1)) / 100
    this.received += (seconds * (use.received ?? 1) * 1000) / 8
    this.sent += (seconds * (use.sent ?? 0.5) * 1000) / 8
    this.read()
    return this
  }

  /** Minutes with a reading every 2 of them. */
  minutes(count: number, use?: Use): this {
    for (let left = count; left > 0; left -= 2)
      this.after(Math.min(2, left) * MINUTE, use)
    return this
  }

  judge(more: Partial<IdleInput> = {}): ReturnType<typeof idleStart> {
    return idleStart({
      now: this.now,
      samples: this.samples,
      cores: this.cores,
      limits: this.limits,
      ...(this.event == null ? {} : { event: this.event }),
      ...(this.last == null ? {} : { last: this.last }),
      ...more,
    })
  }

  /** As the monitor's pass does: the start is stored for the next. */
  pass(): ReturnType<typeof idleStart> {
    const found = this.judge()
    this.last = found?.since
    return found
  }

  due(): boolean {
    return this.judge()?.due === true
  }

  /** Minutes since the start it answers. */
  idleMinutes(): number | undefined {
    const since = this.judge()?.since
    return since == null ? undefined : (this.now - since) / MINUTE
  }
}

describe('U6 when a test machine is idle', () => {
  it('is due at its pool’s minutes and not before', () => {
    const h = new History().minutes(29)
    assert.deepEqual(h.judge(), { since: START, due: false })
    h.after(MINUTE)
    assert.deepEqual(h.judge(), { since: START, due: true })
    assert.equal(new History().minutes(31).due(), true)
    assert.equal(new History().judge(), undefined, 'one reading says nothing')
    assert.equal(idleStart({ ...input(h), samples: [] }), undefined)
  })

  const input = (h: History): IdleInput => ({
    now: h.now,
    samples: h.samples,
    cores: 1,
    limits: h.limits,
  })

  it('keeps a machine for each condition alone, and not just under both limits', () => {
    const traffic = new History().minutes(20)
    traffic.event = traffic.now
    traffic.minutes(20)
    assert.equal(traffic.due(), false)
    assert.equal(traffic.idleMinutes(), 20)

    assert.equal(new History().minutes(40, { cpu: 0.51 }).judge(), undefined)
    assert.equal(
      new History(4).minutes(40, { cpu: 0.51 }).judge(),
      undefined,
      'of the whole machine',
    )

    const sent = new History()
      .minutes(20)
      .after(2 * MINUTE, { sent: 2.01 })
      .minutes(20)
    assert.equal(sent.due(), false)
    assert.equal(sent.idleMinutes(), 20)

    const under = { cpu: 0.49, sent: 1.99 }
    assert.equal(new History().minutes(32, under).due(), true)
    assert.equal(new History(4).minutes(32, under).due(), true)
  })

  it('takes a limit reached for use', () => {
    // Figures a double holds exactly, so that "at the limit" is just that.
    const at = (busy: number, sent: number): MonitorSample[] =>
      Array.from({ length: 11 }, (_, n) => ({
        at: START + n * 200 * SECOND,
        uptime: n * 200,
        busySeconds: n * busy,
        receivedBytes: 0,
        sentBytes: n * sent,
      }))
    const judge = (samples: MonitorSample[]): ReturnType<typeof idleStart> =>
      idleStart({
        now: START + 2000 * SECOND,
        samples,
        cores: 1,
        limits: { minutes: 30, cpuPercent: 0.5, sentKbps: 2 },
      })
    assert.equal(judge(at(1, 0)), undefined)
    assert.equal(judge(at(0, 50_000)), undefined)
    assert.equal(judge(at(0.99, 49_999))?.due, true)
  })

  it('allows a timer’s busy minute, and not a job until it has left the window', () => {
    const timer = new History()
      .minutes(14)
      .after(MINUTE, { cpu: 4.4 })
      .minutes(15)
    assert.equal(timer.due(), true)

    const job = new History().minutes(20, { cpu: 6 })
    const ended = job.now
    job.minutes(20)
    assert.equal(job.due(), false)
    let due = job.now
    while (!job.due()) due = job.after(2 * MINUTE).now
    // Its last reading weighs against the 30 quiet minutes a little less than a pass more.
    assert(due - ended >= 28 * MINUTE && due - ended <= 32 * MINUTE)
  })

  it('does not count what a machine receives', () => {
    assert.equal(new History().minutes(30, { received: 50 }).due(), true)
  })

  it('starts the time again after a gap, and says nothing on an old reading', () => {
    const h = new History().minutes(28).after(5 * MINUTE + 1)
    assert.equal(h.judge(), undefined)
    h.minutes(28)
    assert.equal(h.due(), false)
    assert.equal(h.minutes(2).due(), true)

    const five = new History().minutes(28).after(5 * MINUTE)
    assert.equal(five.due(), true, 'five minutes are not a gap')
    assert.equal(five.judge({ now: five.now + 5 * MINUTE })?.due, true)
    assert.equal(five.judge({ now: five.now + 5 * MINUTE + 1 }), undefined)
  })

  it('starts the time again at an event: SSH traffic, a keep, a snapshot', () => {
    const h = new History().minutes(30)
    assert.equal(h.due(), true)
    h.event = h.now - 1
    assert.equal(h.judge(), undefined)
    h.minutes(28)
    assert.equal(h.due(), false)
    // The first reading after the event is what the time counts from.
    assert.equal(h.minutes(4).due(), true)
  })

  it('uses a changed limit and a changed idle time at the next judgement', () => {
    const h = new History().minutes(40, { cpu: 0.8, sent: 5 })
    assert.equal(h.judge(), undefined)
    h.limits = { ...h.limits, cpuPercent: 1 }
    assert.equal(h.judge(), undefined)
    h.limits = { ...h.limits, sentKbps: 6 }
    assert.equal(h.due(), true)
    h.pass()
    h.limits = { ...h.limits, minutes: 60 }
    assert.deepEqual(h.judge(), { since: START, due: false })
    h.limits = { ...h.limits, minutes: 10 }
    assert.equal(h.due(), true)
  })

  it('is due within a reading of its minutes, whatever the time between them', () => {
    for (const minutes of [10, 30, 60, 1440]) {
      const h = new History()
      h.limits = { ...h.limits, minutes }
      let n = 0
      while (!h.due()) {
        // 110 to 150 seconds, in no order.
        h.after((110 + ((n++ * 17) % 41)) * SECOND)
        assert(h.now - START < (minutes + 2.5) * MINUTE, `${minutes} minutes`)
      }
      assert(h.now - START >= minutes * MINUTE)
      assert.equal(h.judge()?.since, START)
    }
  })

  describe('since when', () => {
    /** Quiet until due: the start it showed 4 minutes in, and when it was due after `ended`. */
    const quiet = (h: History, ended: number): void => {
      h.minutes(12)
      const shown = h.judge()
      assert(shown != null, 'idle within 12 minutes')
      assert(Math.abs(shown.since - ended) <= 6 * MINUTE)
      assert.equal(shown.due, false)
      let ends = shown.since + 30 * MINUTE
      while (!h.due()) {
        h.after(2 * MINUTE)
        const next = h.judge()!.since + 30 * MINUTE
        assert(next <= ends, 'the end only moves earlier')
        ends = next
      }
      // Never due before the window itself is under the limit.
      assert(h.now - ended >= 28 * MINUTE)
    }

    it('is about the end of a machine’s first-boot work', () => {
      const h = new History().after(90 * SECOND, { cpu: 95 })
      quiet(h, h.now)
    })

    it('is about the end of a long job that outlived the SSH session', () => {
      const h = new History().minutes(10)
      h.event = h.now
      h.minutes(180, { cpu: 100 })
      quiet(h, h.now)
    })

    it('is about the end of a job in the middle of a long quiet time', () => {
      const h = new History().minutes(26).minutes(6, { cpu: 80 })
      quiet(h, h.now)
    })

    it('stays where it was past the pool’s minutes, until an event', () => {
      const h = new History()
      for (let n = 0; n < 60; n++) {
        h.after(2 * MINUTE)
        h.pass()
      }
      assert.deepEqual(h.judge(), { since: START, due: true })
      // Without the stored start it is judged on the window alone.
      assert.equal(
        idleStart({ ...input(h) })?.since,
        h.now - 30 * MINUTE,
        'the window',
      )
      h.event = h.now + 1
      h.after(2 * MINUTE)
      assert.equal(h.judge()?.since, undefined)
      h.after(2 * MINUTE)
      assert.equal(h.judge()?.since, h.now - 2 * MINUTE)
    })
  })

  it('never takes the master’s own visits for use, one 30 seconds after another included', () => {
    const h = new History()
    // 0.6 kbps of its own, and 6 KB out for each visit.
    const visit = (ms: number): History =>
      h.after(ms, { sent: 0.6 + 48 / (ms / SECOND) })
    for (let n = 0; n < 15; n++) visit(2 * MINUTE)
    assert.equal(h.due(), true)
    visit(30 * SECOND)
    assert.equal(h.due(), true)
    visit(90 * SECOND)
    assert.equal(h.due(), true)
  })

  it('takes bandwidth over 100 seconds or more', () => {
    const h = new History().after(30_000).after(70_000).after(30_000)
    assert.deepEqual(
      h.samples.map((_, index) => rateBase(h.samples, index)),
      [-1, -1, 0, 1],
    )
  })
})
