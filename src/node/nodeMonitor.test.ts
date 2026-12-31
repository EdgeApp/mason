import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { statfs } from 'node:fs/promises'
import { loadavg, totalmem } from 'node:os'
import path from 'node:path'
import { describe, it } from 'mocha'
import { Link } from '../link/link.js'
import { memoryPair } from '../link/wire.js'
import { MONITOR_SCRIPT } from '../master/machines/monitorScript.js'
import { parseReading } from '../master/machines/monitors.js'
import { FakeClock } from '../test/fakeClock.js'
import {
  linuxReader,
  macCards,
  macMemoryUsed,
  macReader,
  NODE_MONITOR,
  NodeMonitor,
  readerFor,
  runTool,
  type CardCounters,
  type CpuCounters,
  type NodeMonitorSettings,
  type NodeReader,
  type NodeReading,
  type Usage,
} from './nodeMonitor.js'

const never = new AbortController().signal

/** A `/proc/stat` of some cores; `line` is ticks: user nice system idle iowait irq softirq steal. */
const stat = (cores: number, line: string): string =>
  `cpu  ${line}\n${Array.from({ length: cores }, (_, n) => `cpu${n} 1 0 1 9 0 0 0 0\n`).join('')}intr 12345 0 9\nctxt 99\n`

/** `/proc/net/dev` with these interfaces, each with bytes of its own. */
const netDev = (...names: string[]): string =>
  `Inter-|   Receive                |  Transmit\n face |bytes    packets errs|bytes    packets errs\n${names
    .map(
      (name, n) =>
        `${name.padStart(6)}:${3_000_000_000 * 2 ** n} 1 0 0 0 0 0 0 ${5_000_000_000 * 2 ** n} 1 0 0 0 0 0 0\n`,
    )
    .join('')}`

/** `/sys/class/net`'s files for interfaces with a device behind them, or a bridge's. */
const sys = (
  names: string[],
  entry: 'device' | 'bridge' | '',
): Record<string, string> =>
  Object.fromEntries(
    names.map((name) => [
      path.join('sys/class/net', name, entry, 'uevent'),
      '',
    ]),
  )

/** A directory that stands for a computer's `/proc` and `/sys`. */
function fixture(files: Record<string, string> = {}): string {
  const root = mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'node-monitor-'),
  )
  for (const [name, text] of Object.entries({
    'proc/sys/kernel/random/boot_id': '7f3b9a52-0c1d-4e8f-9a6b-2d5c8e1f0a3b\n',
    'proc/uptime': '1000.50 900.00\n',
    'proc/loadavg': '0.42 0.30 0.10 1/99 1234\n',
    'proc/stat': stat(4, '10000 500 2000 900000 7000 300 200 4000'),
    'proc/meminfo':
      'MemTotal:        2000000 kB\nMemFree:          500000 kB\nMemAvailable:    1500000 kB\nBuffers:          100000 kB\nCached:           300000 kB\nHugePages_Total:       0\n',
    'proc/net/dev': netDev('lo', 'eth0'),
    ...sys(['eth0'], 'device'),
    df: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 1000 250 750 25% /\n',
    ...files,
  })) {
    const file = path.join(root, name)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  return root
}

const sum = (cards: Usage['cards'], name: keyof CardCounters): number =>
  [...cards.values()].reduce((total, card) => total + card[name], 0)

describe('A Linux node’s figures', function () {
  this.timeout(30_000)

  const cases: Record<string, Record<string, string>> = {
    'a VM of 4 cores': {},
    '16 cores on an old kernel, without steal or MemAvailable': {
      'proc/stat': stat(16, '100 7 100 900000 11 13 17'),
      'proc/meminfo':
        'MemTotal: 2000000 kB\nMemFree: 500000 kB\nBuffers: 100000 kB\nCached: 300000 kB\n',
    },
    'renamed cards beside tunnels': {
      'proc/net/dev': netDev('lo', 'lan7', 'wg0', 'uplink', 'eth0.10'),
      ...sys(['lan7', 'uplink'], 'device'),
      ...sys(['wg0', 'eth0.10'], ''),
    },
    'a card behind a bridge': {
      'proc/net/dev': netDev('lo', 'br0', 'eth0'),
      ...sys(['br0'], 'bridge'),
    },
    'a bond and its members': {
      'proc/net/dev': netDev('lo', 'bond0', 'eth0', 'eth1', 'bond0.7'),
      ...sys(['eth1'], 'device'),
      ...sys(['bond0', 'bond0.7'], ''),
    },
  }
  for (const [name, files] of Object.entries(cases))
    it(`U2 are the test VM monitor's own: ${name}`, async () => {
      await same(fixture(files))
    })

  it('U2 are the test VM monitor’s own: a container with no card', async () => {
    const root = fixture({
      'proc/net/dev': netDev(
        ...['lo', 'docker0', 'veth1a', 'br0', 'eth0', 'eth1', 'cali12'],
      ),
    })
    // A `device` stood for the default fixture's card: this one has none.
    const bare = mkdtempSync(path.join(root, 'bare-'))
    for (const name of [
      'proc/sys/kernel/random/boot_id',
      ...['proc/uptime', 'proc/loadavg', 'proc/stat', 'proc/meminfo'],
      ...['proc/net/dev', 'df'],
    ]) {
      mkdirSync(path.dirname(path.join(bare, name)), { recursive: true })
      writeFileSync(
        path.join(bare, name),
        readFileSync(path.join(root, name), 'utf8'),
      )
    }
    // Without /sys at all, and with one that names a bridge.
    assert.deepEqual(
      [...(await linuxReader(bare).usage(never)).cards.keys()],
      ['br0', 'eth0', 'eth1'],
    )
    await same(bare)
    mkdirSync(path.join(bare, 'sys/class/net/br0/bridge'), { recursive: true })
    assert.deepEqual(
      [...(await linuxReader(bare).usage(never)).cards.keys()],
      ['eth0', 'eth1'],
    )
    await same(bare)
  })

  /** Compares the reader with the shell script, run over the same files. */
  async function same(root: string): Promise<void> {
    const ran = spawnSync('sh', ['-s', 'once'], {
      input: MONITOR_SCRIPT,
      env: { PATH: process.env.PATH, MASON_MONITOR_ROOT: root },
      encoding: 'utf8',
    })
    assert.equal(ran.status, 0, ran.stderr)
    const script = parseReading(
      readFileSync(path.join(root, 'run/mason-monitor/reading'), 'utf8'),
    )
    const reader = linuxReader(root)
    const usage = await reader.usage(never)
    assert.deepEqual(await reader.cpu(), {
      cores: script.cores,
      busySeconds: script.busySeconds,
    })
    assert.deepEqual(
      {
        memoryTotalBytes: usage.memoryTotalBytes,
        memoryUsedBytes: usage.memoryUsedBytes,
        receivedBytes: sum(usage.cards, 'receivedBytes'),
        sentBytes: sum(usage.cards, 'sentBytes'),
      },
      {
        memoryTotalBytes: script.memoryTotalBytes,
        memoryUsedBytes: script.memoryUsedBytes,
        receivedBytes: script.receivedBytes,
        sentBytes: script.sentBytes,
      },
    )
  }

  it('U2 fail without a CPU or a memory total', async () => {
    const root = fixture({
      'proc/stat': 'intr 1\n',
      'proc/meminfo': 'MemFree: 1 kB\n',
    })
    await assert.rejects(linuxReader(root).cpu(), /has no CPU/)
    await assert.rejects(linuxReader(root).usage(never), /no MemTotal/)
    await assert.rejects(linuxReader(path.join(root, 'none')).cpu(), /ENOENT/)
  })

  // The files are Linux's own, so only a Linux computer has them.
  ;(process.platform === 'linux' ? it : it.skip)(
    'U2 are this computer’s, read from its own files',
    async () => {
      const reader = readerFor('linux')!
      const usage = await reader.usage(never)
      assert.equal(usage.memoryTotalBytes, totalmem())
      assert(usage.memoryUsedBytes > 0)
      assert((await reader.cpu()).busySeconds > 0)
    },
  )
})

const vmStat = (page: number, without?: string): string =>
  `Mach Virtual Memory Statistics: (page size of ${page} bytes)
Pages free:                                   325612.
Pages wired down:                             395101.
Pages purgeable:                               59567.
"Translation faults":                    98490449848.
Pages purged:                               40647004.
File-backed pages:                           1156821.
Anonymous pages:                             2145314.
Pages stored in compressor:                   460577.
Pages occupied by compressor:                 114763.
`
    .split('\n')
    .filter((line) => without == null || !line.startsWith(without))
    .join('\n')

const NETSTAT = `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                      1746193996     0 1175740658727 1746193996     0 1175740658727     0
lo0        16384 127           127.0.0.1       1746193996     - 1175740658727 1746193996     - 1175740658727     -
en0        1500  <Link#14>   02:00:00:00:00:01    10     0 9000000000        20     0 7000000000     0
en0        1500  192.0.2         192.0.2.10       10     - 9000000000        20     - 7000000000     -
en0        1500  fe80::1%en0 fe80:e::1            10     - 9000000000        20     - 7000000000     -
en5*       1500  <Link#8>                          3     0        300         4     0        400     0
ap1        1500  <Link#13>   02:00:00:00:00:02     0     0          1      1424     0     128160     0
bridge0    1500  <Link#15>   02:00:00:00:00:03     0     0          2         0     0          2     0
awdl0      1500  <Link#16>   02:00:00:00:00:04     0     0          4         0     0          4     0
utun0      1500  <Link#18>                         0     0          8         1     0         80     0
`

describe('A Mac node’s figures', () => {
  it('U3 count memory as Activity Monitor does, with pages of 4 KB and 16 KB', () => {
    const pages = 2145314 - 59567 + 395101 + 114763
    assert.equal(macMemoryUsed(vmStat(4096)), pages * 4096)
    assert.equal(macMemoryUsed(vmStat(16384)), pages * 16384)
  })

  it('U3 count each en interface once, with and without an address, past 32 bits', () => {
    assert.deepEqual(
      [...macCards(NETSTAT)],
      [
        ['en0', { receivedBytes: 9_000_000_000, sentBytes: 7_000_000_000 }],
        ['en5', { receivedBytes: 300, sentBytes: 400 }],
      ],
    )
  })

  it('U3 fail on a missing line, a row without its counters, and no card', () => {
    for (const line of [
      ...['Anonymous pages', 'Pages purgeable', 'Pages wired down'],
      'Pages occupied by compressor',
    ])
      assert.throws(
        () => macMemoryUsed(vmStat(4096, line)),
        new RegExp(`vm_stat gave no ${line}`),
      )
    assert.throws(() => macMemoryUsed(vmStat(4096, 'Mach')), /no page size/)
    assert.throws(
      () => macCards('en0 1500 <Link#14> a b c d e f g'),
      /no bytes for en0/,
    )
    assert.throws(() => macCards('lo0 16384 <Link#1> 1 0 1 1 0 1 0'), /no netw/)
  })

  it('U3 come from the two tools and the system’s own calls, and a tool that fails fails them', async () => {
    const asked: string[][] = []
    const reader = macReader(async (file, args) => {
      asked.push([file, ...args])
      return file.endsWith('vm_stat') ? vmStat(4096) : NETSTAT
    })
    const usage = await reader.usage(never)
    assert.deepEqual(asked, [
      ['/usr/bin/vm_stat'],
      ['/usr/sbin/netstat', '-ibn'],
    ])
    assert.equal(usage.memoryTotalBytes, totalmem())
    assert.deepEqual(
      usage.load.map((value) => typeof value),
      loadavg().map(() => 'number'),
    )
    const disk = await statfs('/')
    assert.equal(usage.diskTotalBytes, disk.blocks * disk.bsize)
    assert(
      usage.diskUsedBytes > 0 && usage.diskUsedBytes < usage.diskTotalBytes,
    )
    const cpu = await reader.cpu()
    assert(cpu.cores >= 1 && cpu.busySeconds > 0)
    await assert.rejects(
      macReader(
        async (file, _args, signal) =>
          await runTool('/bin/sh', ['-c', `exit 3 # ${file}`], signal),
      ).usage(never),
      /\/bin\/sh failed: 3/,
    )
  })

  it('U3 give a tool a time limit, an empty environment but LC_ALL, and no longer than the node runs', async () => {
    assert.equal(
      await runTool('/bin/sh', ['-c', 'echo "$LC_ALL:$HOME"'], never),
      'C:\n',
    )
    await assert.rejects(
      runTool('/bin/sleep', ['20'], never, 100),
      /\/bin\/sleep did not end in 0\.1 s/,
    )
    const stop = new AbortController()
    const running = runTool('/bin/sleep', ['20'], stop.signal)
    stop.abort()
    await assert.rejects(running)
  })

  // vm_stat and netstat's rows are macOS's own, so only a Mac has them.
  ;(process.platform === 'darwin' ? it : it.skip)(
    'U3 are this Mac’s, from its own tools',
    async () => {
      const usage = await readerFor('darwin')!.usage(never)
      assert(usage.memoryUsedBytes > 0)
      assert(usage.memoryUsedBytes < usage.memoryTotalBytes)
      assert(usage.cards.size > 0)
    },
  )
})

/** A computer whose counters the test sets. */
class FakeReader implements NodeReader {
  counters: CpuCounters = { cores: 4, busySeconds: 100 }
  cards: Record<string, [number, number]> = { eth0: [1000, 2000] }
  /** What the next read fails with. */
  error?: string
  /** Holds the next full read until it is called. */
  hold?: Promise<void>
  reads = 0
  async cpu(): Promise<CpuCounters> {
    return { ...this.counters }
  }
  async usage(): Promise<Usage> {
    this.reads++
    await this.hold
    if (this.error != null) throw new Error(this.error)
    return {
      ...FIXED,
      cards: new Map(
        Object.entries(this.cards).map(([name, [receivedBytes, sentBytes]]) => [
          name,
          { receivedBytes, sentBytes },
        ]),
      ),
    }
  }
}

const FIXED = {
  load: [1.9, 2.8, 2.4],
  memoryUsedBytes: 5,
  memoryTotalBytes: 8,
  diskUsedBytes: 3,
  diskTotalBytes: 9,
}

/** Lets what is pending settle. */
const settle = async (): Promise<void> => {
  for (let n = 0; n < 5; n++)
    await new Promise((resolve) => setImmediate(resolve))
}

/** A monitor on a clock and computer of the test's, and what its master is sent. */
class Bench {
  readonly clock = new FakeClock()
  readonly reader = new FakeReader()
  readonly sent: NodeReading[] = []
  readonly lines: string[] = []
  /** What `onReading` was told. */
  readonly told: NodeReading[] = []
  link: Link | undefined
  readonly monitor: NodeMonitor
  constructor(settings: NodeMonitorSettings = {}) {
    this.link = this.connect(this.sent)
    this.monitor = new NodeMonitor({
      clock: this.clock,
      reader: this.reader,
      ...settings,
      link: (): Link | undefined => this.link,
      onReading: (reading): void => void this.told.push(reading),
      log: (line): void => void this.lines.push(line),
    })
  }
  /** A link to a master that keeps what it is sent in `sent`. */
  connect(sent: NodeReading[]): Link {
    const [near, far] = memoryPair()
    new Link(far, {
      localRole: 'master',
      peerRole: 'worker',
      dialer: true,
      methods: {
        events: {
          [NODE_MONITOR]: (params): void =>
            void sent.push(params as NodeReading),
        },
      },
    })
    return new Link(near, {
      localRole: 'worker',
      peerRole: 'master',
      dialer: false,
      methods: {},
    })
  }
  async start(): Promise<void> {
    this.monitor.start()
    await settle()
  }
  /** Moves the clock, in steps that let each look end. */
  async pass(seconds: number): Promise<void> {
    for (let left = seconds; left > 0; left -= 30) {
      this.clock.advance(Math.min(30, left) * 1000)
      await settle()
    }
  }
  /** The latest reading the master was sent. */
  last(): NodeReading {
    return this.sent.at(-1)!
  }
  /** Adds busy seconds and bytes on `eth0`. */
  use(busySeconds: number, received = 0, sent = 0): void {
    this.reader.counters.busySeconds += busySeconds
    const [before, after] = this.reader.cards.eth0!
    this.reader.cards.eth0 = [before + received, after + sent]
  }
}

describe('A node’s monitor', () => {
  it('U4 sends its first reading after 30 seconds, then one every 2 minutes, with exact averages', async () => {
    const bench = new Bench()
    await bench.start()
    await bench.pass(29)
    assert.deepEqual(bench.sent, [])
    // 4 cores for 30 s are 120 s: 12 of them are 10%.
    bench.use(12, 30_000, 60_000)
    await bench.pass(1)
    assert.deepEqual(bench.sent, [
      {
        ...FIXED,
        cpuPercent: 10,
        cpuPeakPercent: 10,
        receivedKbps: 8,
        sentKbps: 16,
        ageMs: 0,
      },
    ])
    // Windows of 0, 50, 10 and 0%: 15% over the 2 minutes, 50% at the most.
    for (const busy of [0, 60, 12, 0]) {
      assert.equal(bench.sent.length, 1)
      bench.use(busy, 150_000, 0)
      await bench.pass(30)
    }
    assert.equal(bench.sent.length, 2)
    const { cpuPercent, cpuPeakPercent, receivedKbps, sentKbps } = bench.last()
    assert.deepEqual(
      [cpuPercent, cpuPeakPercent, receivedKbps, sentKbps],
      [15, 50, 40, 0],
    )
    // The peak is of the time since the last reading alone.
    await bench.pass(120)
    assert.equal(bench.last().cpuPeakPercent, 0)
    assert.equal(bench.reader.reads, 4)
    assert.deepEqual(bench.lines, [])
    await bench.monitor.stop()
  })

  it('U4 measures by the time that passed, not the time it asked for', async () => {
    const bench = new Bench()
    await bench.start()
    await bench.pass(30)
    // The reader answers 30 s late, so the averages are over 150 s.
    let go = (): void => undefined
    await bench.pass(90)
    bench.reader.hold = new Promise((resolve) => {
      go = resolve
    })
    bench.use(0, 150_000, 300_000)
    await bench.pass(60)
    assert.equal(bench.sent.length, 1)
    go()
    await settle()
    assert.equal(bench.sent.length, 2)
    assert.equal(bench.last().receivedKbps, 8)
    assert.equal(bench.last().sentKbps, 16)
    await bench.monitor.stop()
  })

  it('U4 adds nothing for a card that appears, goes, or comes back lower', async () => {
    const bench = new Bench()
    const { reader } = bench
    await bench.start()
    await bench.pass(30)
    const kbps = async (): Promise<Array<number | undefined>> => {
      await bench.pass(120)
      const { receivedKbps, sentKbps } = bench.last()
      return [receivedKbps, sentKbps]
    }
    // A phone on USB, with bytes of its own: only eth0's 15 000 count.
    reader.cards = { eth0: [16_000, 17_000], en9: [9_000_000, 9_000_000] }
    assert.deepEqual(await kbps(), [1, 1])
    // From then on it counts.
    reader.cards = { eth0: [16_000, 17_000], en9: [9_015_000, 9_030_000] }
    assert.deepEqual(await kbps(), [1, 2])
    reader.cards = { eth0: [31_000, 17_000] }
    assert.deepEqual(await kbps(), [1, 0])
    reader.cards = { eth0: [31_000, 17_000], en9: [5, 5] }
    assert.deepEqual(await kbps(), [0, 0])
    // One counter that went back takes the other's word with it.
    reader.cards = { eth0: [46_000, 1], en9: [15_005, 5] }
    assert.deepEqual(await kbps(), [1, 0])
    await bench.monitor.stop()
  })

  it('U4 leaves the CPU out of a reading its counter went back in', async () => {
    const bench = new Bench()
    await bench.start()
    await bench.pass(60)
    bench.reader.counters.busySeconds = 3
    await bench.pass(30)
    bench.use(200)
    await bench.pass(60)
    const reading = bench.last()
    assert.equal('cpuPercent' in reading, false)
    assert.equal(reading.cpuPeakPercent, 100)
    assert.equal(reading.receivedKbps, 0)
    await bench.pass(120)
    assert.equal(bench.last().cpuPercent, 0)
    await bench.monitor.stop()
  })

  it('U4 sends nothing when a reading fails, says why once, and sends the next good one', async () => {
    const bench = new Bench()
    await bench.start()
    await bench.pass(30)
    bench.reader.error = 'no figures'
    await bench.pass(240)
    assert.equal(bench.sent.length, 1)
    assert.deepEqual(bench.lines, [
      "This node's CPU, memory, disk and network could not be read: no figures",
    ])
    delete bench.reader.error
    // Its averages are since the last good one: 360 s.
    bench.use(144, 45_000)
    await bench.pass(120)
    assert.equal(bench.last().cpuPercent, 10)
    assert.equal(bench.last().receivedKbps, 1)
    // A later failure is said again.
    bench.reader.error = 'none again'
    await bench.pass(120)
    assert.equal(bench.lines.length, 2)
    await bench.monitor.stop()
  })

  it('U4 has no averages in its first reading when the baseline failed', async () => {
    const bench = new Bench()
    bench.reader.error = 'not yet'
    await bench.start()
    delete bench.reader.error
    await bench.pass(30)
    assert.deepEqual(bench.sent, [{ ...FIXED, cpuPeakPercent: 0, ageMs: 0 }])
    await bench.monitor.stop()
  })

  it('U4 does not double a slow reading', async () => {
    const bench = new Bench()
    await bench.start()
    let go = (): void => undefined
    bench.reader.hold = new Promise((resolve) => {
      go = resolve
    })
    await bench.pass(30 + 240)
    // The baseline, and the one still running.
    assert.equal(bench.reader.reads, 2)
    delete bench.reader.hold
    go()
    await settle()
    assert.equal(bench.sent.length, 1)
    // The one that came due meanwhile is taken at the next look.
    await bench.pass(30)
    assert.equal(bench.sent.length, 2)
    await bench.monitor.stop()
  })

  it('U4 sends its latest, with its age, on each link the master configures, and nothing at a link’s opening', async () => {
    const bench = new Bench()
    bench.link!.close()
    bench.link = undefined
    await bench.start()
    bench.monitor.configured(bench.connect(bench.sent))
    await settle()
    assert.deepEqual(bench.sent, [])
    // Read with no link, then with one that closed: neither throws.
    await bench.pass(30)
    const closed = bench.connect(bench.sent)
    closed.close()
    bench.link = closed
    await bench.pass(120)
    assert.deepEqual(bench.lines, [])
    bench.clock.advance(7000)
    bench.link = bench.connect(bench.sent)
    await settle()
    assert.deepEqual(bench.sent, [])
    bench.monitor.configured(bench.link)
    await settle()
    assert.deepEqual(
      bench.sent.map(({ ageMs }) => ageMs),
      [7000],
    )
    await bench.monitor.stop()
  })

  it('U3 tells its own process each reading, with a link or none, and no reading twice', async () => {
    const bench = new Bench()
    const { link } = bench
    bench.link = undefined
    await bench.start()
    // The baseline is no reading.
    assert.deepEqual(bench.told, [])
    await bench.pass(30)
    bench.use(48)
    await bench.pass(120)
    assert.deepEqual(bench.sent, [])
    assert.deepEqual(
      bench.told.map(({ cpuPercent, ageMs }) => [cpuPercent, ageMs]),
      [
        [0, 0],
        [10, 0],
      ],
    )
    bench.link = link
    bench.monitor.configured(link!)
    await settle()
    assert.equal(bench.sent.length, 1)
    assert.equal(bench.told.length, 2)
    await bench.pass(120)
    assert.deepEqual(bench.last(), bench.told[2])
    await bench.monitor.stop()
  })

  it('U4 stops its timers and sends nothing more, a read in progress included', async () => {
    const bench = new Bench()
    await bench.start()
    await bench.pass(30)
    let go = (): void => undefined
    bench.reader.hold = new Promise((resolve) => {
      go = resolve
    })
    await bench.pass(120)
    const stopped = bench.monitor.stop()
    go()
    await stopped
    assert.deepEqual(bench.clock.pending(), [])
    bench.monitor.configured(bench.link!)
    await settle()
    assert.equal(bench.sent.length, 1)
    assert.deepEqual(bench.lines, [])
  })

  it('U4 never starts on a system it cannot read', async () => {
    const lines: string[] = []
    const clock = new FakeClock()
    const monitor = new NodeMonitor({
      platform: 'win32',
      clock,
      link: (): undefined => undefined,
      log: (line): void => void lines.push(line),
    })
    monitor.start()
    await settle()
    assert.deepEqual(clock.pending(), [])
    await monitor.stop()
    assert.deepEqual(lines, [])
  })
})
