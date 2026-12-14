import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'mocha'
import { FakeTart } from '../test/fakeTart.js'
import { IMAGE_CATALOG, imageOffers } from './images.js'
import { SOFTNET_DIR, softnetReady } from './softnet.js'
import { parseVnc, TartCli, TartError, tartProgram } from './tart.js'

describe('the tart command line', () => {
  it('U2.5 passes TART_NO_AUTO_PRUNE on every call and builds each command', async () => {
    const tart = new FakeTart()
    const cli = tart.cli()
    tart.pulledImages.add('ghcr.io/cirruslabs/ubuntu:24.04')
    assert.equal(await cli.version(), '2.43.0')
    await cli.clone('ghcr.io/cirruslabs/ubuntu:24.04', 'mason-a')
    await cli.set('mason-a', {
      cpus: 2,
      memoryMb: 2048,
      diskGb: 30,
      macos: false,
    })
    await cli.set('mason-a', { cpus: 1, memoryMb: 1024, macos: false })
    const dir = mkdtempSync(
      path.join(process.env.MASON_TEST_ROOT ?? os.tmpdir(), 'tart-'),
    )
    assert.equal(cli.run('mason-a', path.join(dir, 'a.log')), 4242)
    assert.equal(await cli.ip('mason-a', 5), '192.168.64.2')
    await cli.stop('mason-a')
    await cli.delete('mason-a')
    assert.deepEqual(tart.lines(), [
      '--version',
      'clone ghcr.io/cirruslabs/ubuntu:24.04 mason-a',
      'set mason-a --cpu 2 --memory 2048 --disk-size 30 --random-mac',
      'set mason-a --cpu 1 --memory 1024 --random-mac',
      'run mason-a --no-graphics --vnc-experimental --net-softnet',
      'ip mason-a --wait 5',
      'stop mason-a',
      'delete mason-a',
    ])
    for (const call of tart.calls) {
      assert.equal(call.env.TART_NO_AUTO_PRUNE, '1')
      // Tart finds the helper's softnet before Homebrew's.
      assert(call.env.PATH?.startsWith(`${SOFTNET_DIR}:`))
    }
    assert.match(readFileSync(path.join(dir, 'a.log'), 'utf8'), /VNC server/)
  })

  it("U2.25 finds the helper's softnet in its own directory only, root's and set-user-ID", () => {
    const dir = mkdtempSync(
      path.join(process.env.MASON_TEST_ROOT ?? os.tmpdir(), 'softnet-'),
    )
    const softnetDir = path.join(dir, 'softnet')
    const cli = new TartCli({
      run: async (): Promise<{
        code: number
        stdout: string
        stderr: string
      }> => ({ code: 0, stdout: '', stderr: '' }),
      softnetDir,
    })
    assert.equal(cli.env().PATH?.split(':')[0], softnetDir)
    assert.equal(cli.softnet(), false)
    mkdirSync(softnetDir, { mode: 0o755 })
    writeFileSync(path.join(softnetDir, 'softnet'), '', { mode: 0o755 })
    const owner = process.getuid?.() ?? 0
    // Not set-user-ID; then another account's (not root's: the tests' own).
    assert.equal(softnetReady(softnetDir, owner), false)
    chmodSync(path.join(softnetDir, 'softnet'), 0o4755)
    assert.equal(softnetReady(softnetDir, owner), true)
    assert.equal(cli.softnet(), owner === 0)
    // A program others can change, or in a directory they can, is not ready.
    chmodSync(path.join(softnetDir, 'softnet'), 0o4775)
    assert.equal(softnetReady(softnetDir, owner), false)
    chmodSync(path.join(softnetDir, 'softnet'), 0o4755)
    chmodSync(softnetDir, 0o777)
    assert.equal(softnetReady(softnetDir, owner), false)
    chmodSync(softnetDir, 0o755)
    chmodSync(dir, 0o777)
    assert.equal(softnetReady(softnetDir, owner), false)
    chmodSync(dir, 0o755)
    // A link to a directory is not one.
    const linked = path.join(dir, 'linked')
    symlinkSync(softnetDir, linked)
    assert.equal(softnetReady(linked, owner), false)
    assert.equal(softnetReady(softnetDir, owner), true)
  })

  it('U2.6 gives a macOS clone a new serial number as well as a MAC address', async () => {
    const tart = new FakeTart()
    const cli = tart.cli()
    await cli
      .set('x', { cpus: 2, memoryMb: 4096, macos: true })
      .catch(() => undefined)
    assert.equal(
      tart.lines()[0],
      'set x --cpu 2 --memory 4096 --random-mac --random-serial',
    )
  })

  it('U2.7 reads the JSON it lists and gets, and the VNC line it prints', async () => {
    const tart = new FakeTart()
    tart.foreign('dev', { os: 'darwin', cpus: 4, memoryMb: 8192 })
    tart.pulledImages.add('ghcr.io/cirruslabs/macos-tahoe-base:latest')
    const cli = tart.cli()
    assert.deepEqual(
      (await cli.list()).map((entry) => [
        entry.Name,
        entry.Source,
        entry.State,
      ]),
      [
        ['ghcr.io/cirruslabs/macos-tahoe-base:latest', 'OCI', 'stopped'],
        ['dev', 'local', 'running'],
      ],
    )
    assert.deepEqual(await cli.get('dev'), {
      CPU: 4,
      Memory: 8192,
      Disk: 50,
      OS: 'darwin',
      State: 'running',
      Running: true,
    })
    const offers = imageOffers(await cli.pulled())
    const base = offers.find((offer) => offer.id === 'macos-tahoe-base')!
    assert.deepEqual([base.pulled, base.minDiskGb], [true, 50])
    assert.deepEqual(
      offers.find((offer) => offer.id === 'ubuntu'),
      {
        id: 'ubuntu',
        label: 'Ubuntu',
        os: 'linux',
        ref: 'ghcr.io/cirruslabs/ubuntu:24.04',
        minDiskGb: 20,
        pulled: false,
      },
    )
    // A Linux image offered at a release is pulled at that tag, never
    // `latest`, so every host makes the release it is recorded as.
    for (const entry of IMAGE_CATALOG)
      if (entry.os === 'linux' && entry.version != null)
        assert(entry.ref.endsWith(`:${entry.version}`), entry.ref)
    assert.deepEqual(
      parseVnc(
        'starting\nVNC server is running at vnc://:hello%20there@127.0.0.1:59123\n',
      ),
      { port: 59123, password: 'hello there' },
    )
    assert.equal(parseVnc('nothing here'), undefined)
  })

  it('U2.8 a failed command is a TartError with its output; a missing tart has no version', async () => {
    const tart = new FakeTart()
    const cli = tart.cli()
    await assert.rejects(
      cli.get('nope'),
      (error: Error) =>
        error instanceof TartError &&
        error.code === 1 &&
        /tart get failed \(1\): the specified VM "nope" does not exist/.test(
          error.message,
        ),
    )
    tart.installed = false
    assert.equal(await cli.version(), undefined)
    assert.equal(tartProgram(['/nonexistent/tart']), 'tart')
  })

  it('U2.9 passes a timeout to each command', async () => {
    const timeouts: Array<number | undefined> = []
    const cli = new TartCli({
      run: async (
        _command,
        args,
        options,
      ): Promise<{ code: number; stdout: string; stderr: string }> => {
        timeouts.push(options?.timeoutMs)
        if (args[0] === 'ip')
          return { code: 1, stdout: '', stderr: 'timed out' }
        return { code: 0, stdout: '[]', stderr: '' }
      },
      program: (): string => 'tart',
    })
    await cli.list()
    await assert.rejects(cli.ip('a', 30), /timed out/)
    assert.deepEqual(timeouts, [600_000, 45_000])
  })

  it('U2.10 retries a pull the registry failed with a 5xx, three times at most, and nothing else', async () => {
    const tart = new FakeTart()
    const cli = tart.cli()
    tart.pullFailures.push(
      'Error: unexpected status code 503 Service Unavailable',
      'Error: 502 Bad Gateway',
    )
    await cli.pull('ghcr.io/cirruslabs/ubuntu:24.04')
    assert(tart.pulledImages.has('ghcr.io/cirruslabs/ubuntu:24.04'))
    assert.equal(
      tart.lines().filter((line) => line.startsWith('pull')).length,
      3,
    )

    const again = new FakeTart()
    again.pullFailures.push('503', '503', '503', '503')
    await assert.rejects(
      again.cli().pull('ghcr.io/cirruslabs/ubuntu:24.04'),
      TartError,
    )
    assert.equal(again.lines().length, 3)

    const unknown = new FakeTart()
    await assert.rejects(
      unknown.cli().pull('ghcr.io/nope:latest'),
      /manifest unknown/,
    )
    assert.equal(unknown.lines().length, 1)

    // The default backoff waits between attempts.
    const waits: number[] = []
    const timed = new FakeTart()
    timed.pullFailures.push('503')
    await new TartCli({
      run: timed.run,
      program: (): string => 'tart',
      sleep: async (ms): Promise<void> => {
        waits.push(ms)
      },
    }).pull('ghcr.io/cirruslabs/ubuntu:24.04')
    assert.deepEqual(waits, [30_000])
  })
})
