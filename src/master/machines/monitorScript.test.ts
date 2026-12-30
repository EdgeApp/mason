import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { describe, it } from 'mocha'
import {
  INSTALL_SCRIPT,
  MONITOR_SCRIPT,
  MONITOR_UNIT,
  MONITOR_VERSION,
  monitorVersion,
  READ_COMMAND,
  READ_MARK,
} from './monitorScript.js'
import { parseReading, type MonitorReading } from './monitors.js'

const BOOT = '7f3b9a52-0c1d-4e8f-9a6b-2d5c8e1f0a3b'

/** Ticks of a `/proc/stat` cpu line: user nice system idle iowait irq softirq steal. */
const stat = (cores: number, line: string): string =>
  `cpu  ${line}\n${Array.from({ length: cores }, (_, n) => `cpu${n} 1 0 1 9 0 0 0 0 0 0\n`).join('')}intr 12345 0 9\nctxt 99\nprocs_running 1\n`

const NET = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 999999999 1 0 0 0 0 0 0 999999999 1 0 0 0 0 0 0
  eth0: 3000000000 1 0 0 0 0 0 0 5000000000 1 0 0 0 0 0 0
  eth1:200 1 0 0 0 0 0 0 40 1 0 0 0 0 0 0
docker0: 777 1 0 0 0 0 0 0 777 1 0 0 0 0 0 0
veth1: 777 1 0 0 0 0 0 0 777 1 0 0 0 0 0 0
  br-1: 777 1 0 0 0 0 0 0 777 1 0 0 0 0 0 0
virbr0: 777 1 0 0 0 0 0 0 777 1 0 0 0 0 0 0
  cni0: 777 1 0 0 0 0 0 0 777 1 0 0 0 0 0 0
flannel.1: 777 1 0 0 0 0 0 0 777 1 0 0 0 0 0 0
cali12ab: 777 1 0 0 0 0 0 0 777 1 0 0 0 0 0 0
podman0: 777 1 0 0 0 0 0 0 777 1 0 0 0 0 0 0
lxdbr0: 777 1 0 0 0 0 0 0 777 1 0 0 0 0 0 0
 vnet0: 777 1 0 0 0 0 0 0 777 1 0 0 0 0 0 0
`

const DF = `Filesystem     1024-blocks    Used Available Capacity Mounted on
/dev/vda1         50620216 5062020  45541812      11% /
`

/** A directory that stands for a VM's `/proc`, `/run` and `df`. */
class Fixture {
  readonly root = mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'monitor-'),
  )
  constructor(files: Record<string, string> = {}) {
    for (const [name, text] of Object.entries({
      'proc/sys/kernel/random/boot_id': `${BOOT}\n`,
      'proc/uptime': '1000.50 900.00\n',
      'proc/loadavg': '0.42 0.30 0.10 1/99 1234\n',
      'proc/stat': stat(4, '10000 500 2000 900000 7000 300 200 4000 0 0'),
      'proc/meminfo':
        'MemTotal:        2000000 kB\nMemFree:          500000 kB\nMemAvailable:    1500000 kB\nBuffers:          100000 kB\nCached:           300000 kB\n',
      'proc/net/dev': NET,
      df: DF,
      ...files,
    }))
      this.write(name, text)
  }
  write(name: string, text: string): void {
    const file = path.join(this.root, name)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  get file(): string {
    return path.join(this.root, 'run/mason-monitor/reading')
  }
  /** Runs the script once, as `shell` reads it, and answers its reading. */
  once(shell = 'sh'): MonitorReading {
    const ran = spawnSync(shell, ['-s', 'once'], {
      input: MONITOR_SCRIPT,
      env: { PATH: process.env.PATH, MASON_MONITOR_ROOT: this.root },
      encoding: 'utf8',
    })
    assert.equal(ran.status, 0, ran.stderr)
    assert.equal(ran.stderr, '')
    return parseReading(readFileSync(this.file, 'utf8'))
  }
}

/** Every shell here a VM's `/bin/sh` may be. */
const shells = ['sh', ...['/bin/dash', '/bin/bash'].filter(existsSync)]

describe('The monitor on a test VM', function () {
  this.timeout(30_000)

  for (const shell of shells)
    it(`U1 writes the exact figures of /proc and df, run by ${shell}`, () => {
      const reading = new Fixture().once(shell)
      assert.deepEqual(reading, {
        boot: BOOT,
        uptime: 1000.5,
        cores: 4,
        // user, nice, system, irq and softirq: not I/O wait, not steal.
        busySeconds: 130,
        // Before a second sample, the average since boot.
        cpuPeakPercent: 3.25,
        load: [0.42, 0.3, 0.1],
        memoryTotalBytes: 2_048_000_000,
        memoryUsedBytes: 512_000_000,
        diskTotalBytes: 50620216 * 1024,
        diskUsedBytes: 5062020 * 1024,
        // eth0 and eth1 alone, past 32 bits.
        receivedBytes: 3_000_000_200,
        sentBytes: 5_000_000_040,
      })
    })

  it('U1 reads 16 cores, an old kernel without steal or MemAvailable, and a long device name', () => {
    const reading = new Fixture({
      'proc/stat': stat(16, '100 0 100 900000 0 0 0'),
      'proc/meminfo':
        'MemTotal: 2000000 kB\nMemFree: 500000 kB\nBuffers: 100000 kB\nCached: 300000 kB\n',
      df: `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/mapper/a-very-long-volume-group-name-indeed-root\n 1000 250 750 25% /\n`,
    }).once()
    assert.equal(reading.cores, 16)
    assert.equal(reading.busySeconds, 2)
    assert.equal(reading.memoryUsedBytes, 1_100_000 * 1024)
    assert.equal(reading.diskTotalBytes, 1000 * 1024)
    assert.equal(reading.diskUsedBytes, 250 * 1024)
  })

  it('U1 leaves out a bridge of any name, by the kernel’s own word', () => {
    const net = NET.replace('eth1:', 'lan7:').replace(
      '    lo:',
      '   br0:5000 1 0 0 0 0 0 0 6000 1 0 0 0 0 0 0\n    lo:',
    )
    const counted = (files: Record<string, string>): number[] => {
      const { receivedBytes, sentBytes } = new Fixture({
        'proc/net/dev': net,
        ...files,
      }).once()
      return [receivedBytes, sentBytes]
    }
    const none = { 'sys/class/net/eth0/address': '' }
    assert.deepEqual(counted(none), [3_000_005_200, 5_000_006_040])
    const one = { ...none, 'sys/class/net/br0/bridge/bridge_id': '' }
    assert.deepEqual(counted(one), [3_000_000_200, 5_000_000_040])
    // Two, and one named as the start of another interface's name.
    assert.deepEqual(
      counted({
        ...one,
        'sys/class/net/lan7/bridge/bridge_id': '',
        'sys/class/net/eth/bridge/bridge_id': '',
      }),
      [3_000_000_000, 5_000_000_000],
    )
  })

  it('U1 counts the network cards alone, whatever they are called, by the kernel’s own word', () => {
    /** Interfaces of 1 received byte and 10 sent, doubled for each after the first. */
    const counted = (
      names: readonly string[],
      cards: readonly string[],
      files: Record<string, string> = {},
    ): string[] => {
      const { receivedBytes, sentBytes } = new Fixture({
        'proc/net/dev': `Inter-| Receive | Transmit\n face |bytes |bytes\n${names
          .map((name, n) => `${name}: ${2 ** n} 1 0 0 0 0 0 0 ${2 ** n * 10}`)
          .map((line) => `${line} 1 0 0 0 0 0 0\n`)
          .join('')}`,
        ...Object.fromEntries(
          names.map((name) => [`sys/class/net/${name}/address`, '']),
        ),
        // What `device` leads to is a directory; a virtio card's says so.
        ...Object.fromEntries(
          cards.map((name) => [
            `sys/class/net/${name}/device/modalias`,
            'virtio:d00000001v00001AF4\n',
          ]),
        ),
        ...files,
      }).once()
      assert.equal(sentBytes, receivedBytes * 10)
      return names.filter((_, n) => (receivedBytes & (2 ** n)) !== 0)
    }
    const virtual = [
      ...['lo', 'tun0', 'tap0', 'wg0', 'tailscale0', 'eth0.10', 'vlan5'],
      ...['docker0', 'veth1a2b', 'br-1', 'bond0', 'dummy0'],
    ]
    // A DigitalOcean, a Proxmox and a Tart guest's virtio cards.
    for (const cards of [['eth0', 'eth1'], ['ens18'], ['enp0s1']])
      assert.deepEqual(counted([...virtual, ...cards], cards), cards)
    // A bond counts by its members, and a card by any name it was given.
    assert.deepEqual(
      counted(['lo', 'bond0', 'eth0', 'eth1', 'bond0.7'], ['eth0', 'eth1']),
      ['eth0', 'eth1'],
    )
    assert.deepEqual(counted(['lo', 'wg0', 'lan', 'vnet'], ['lan', 'vnet']), [
      'lan',
      'vnet',
    ])
    // A card behind a bridge counts, the bridge does not.
    const bridge = { 'sys/class/net/br0/bridge/bridge_id': '' }
    assert.deepEqual(counted(['lo', 'br0', 'eth0'], ['eth0'], bridge), ['eth0'])
    // No card is known: only the names and the bridges are left out.
    assert.deepEqual(
      counted(['lo', 'br0', 'docker0', 'eth0', 'eth1'], [], bridge),
      ['eth0', 'eth1'],
    )
  })

  it('U1 answers the busiest 30 seconds of the last 2 minutes', () => {
    const vm = new Fixture()
    /** A reading at an uptime, with this many busy seconds so far, on 4 cores. */
    const at = (uptime: number, busy: number): number => {
      vm.write('proc/uptime', `${uptime} 0\n`)
      vm.write('proc/stat', stat(4, `${busy * 100} 0 0 0 0 0 0 0 0 0`))
      return vm.once().cpuPeakPercent
    }
    at(1000, 100)
    assert.equal(at(1030, 106), 5)
    assert.equal(at(1060, 166), 50)
    assert.equal(at(1090, 178), 50)
    // Asked again at once: no window this short is counted.
    assert.equal(at(1091, 182), 50)
    assert.equal(at(1120, 178), 50)
    assert.equal(at(1150, 178), 50)
    // The busy window has left the 2 minutes; the next busiest stands.
    assert.equal(at(1180, 178), 10)
    // Samples of a boot before this one are dropped.
    assert.equal(at(100, 20), 5)
  })

  it('U1 replaces the reading by rename, and leaves the last one when a figure cannot be read', () => {
    const vm = new Fixture()
    vm.once()
    const first = statSync(vm.file).ino
    vm.once()
    assert.notEqual(statSync(vm.file).ino, first)
    assert.deepEqual(readdirSync(path.dirname(vm.file)).sort(), [
      'reading',
      'samples',
    ])
    const before = readFileSync(vm.file, 'utf8')
    vm.write('df', '')
    const ran = spawnSync('sh', ['-s', 'once'], {
      input: MONITOR_SCRIPT,
      env: { PATH: process.env.PATH, MASON_MONITOR_ROOT: vm.root },
    })
    assert.notEqual(ran.status, 0)
    assert.equal(readFileSync(vm.file, 'utf8'), before)
  })

  it('U1 has another version when the script or the unit changes', () => {
    assert.match(MONITOR_VERSION, /^[0-9a-f]{12}$/)
    assert.equal(monitorVersion(MONITOR_SCRIPT, MONITOR_UNIT), MONITOR_VERSION)
    assert.notEqual(
      monitorVersion(`${MONITOR_SCRIPT}\n`, MONITOR_UNIT),
      MONITOR_VERSION,
    )
    assert.notEqual(
      monitorVersion(MONITOR_SCRIPT, `${MONITOR_UNIT}\n`),
      MONITOR_VERSION,
    )
  })

  it('U1 the installer writes the script, the unit and then the version, and says why it cannot', () => {
    const root = new Fixture().root
    const log = path.join(root, 'systemctl.log')
    // The installer's own paths, moved under the fixture.
    const moved = INSTALL_SCRIPT.replaceAll(
      '/usr/local/lib/mason-monitor',
      `${root}/lib`,
    )
      .replaceAll('/etc/systemd/system', root)
      .replaceAll('/run/systemd/system', `${root}/systemd`)
    const install = (): { status: number | null; stderr: string } =>
      spawnSync('sh', ['-s', 'mason-monitor'], {
        input: `systemctl() { echo "$@" >> '${log}'; }\n${moved}`,
        encoding: 'utf8',
      })
    const none = install()
    assert.equal(none.status, 1)
    assert.equal(none.stderr, 'the machine does not run systemd\n')
    assert.equal(existsSync(`${root}/lib`), false)
    mkdirSync(`${root}/systemd`)
    assert.equal(install().status, 0)
    assert.equal(readFileSync(`${root}/lib/monitor`, 'utf8'), MONITOR_SCRIPT)
    assert.match(
      readFileSync(`${root}/mason-monitor.service`, 'utf8'),
      /Restart=always/,
    )
    assert.equal(
      readFileSync(`${root}/lib/version`, 'utf8'),
      `${MONITOR_VERSION}\n`,
    )
    assert.equal(
      readFileSync(log, 'utf8'),
      'daemon-reload\nenable --quiet mason-monitor.service\nrestart mason-monitor.service\n',
    )
    // What a visit prints, before and after.
    const read = (shell: string): string =>
      spawnSync(
        shell,
        [
          '-c',
          READ_COMMAND.replace('/usr/local/lib/mason-monitor', `${root}/lib`)
            .replace('/proc/', `${root}/proc/`)
            .replace('/run/mason-monitor', `${root}/run`),
        ],
        { encoding: 'utf8' },
      ).stdout
    for (const shell of shells) {
      assert.equal(
        read(shell),
        `\n${READ_MARK}\n${MONITOR_VERSION}\n1000.50\n\n`,
        shell,
      )
    }
  })
})
