import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import {
  connect,
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'mocha'
import ssh2 from 'ssh2'
import { sshKeyPair } from '../master/relay/onward.js'
import { FakeTart } from '../test/fakeTart.js'
import { SilentPeer } from '../test/silentPeer.js'
import type { SystemRun } from '../worker/system/index.js'
import { CapacityError } from './capacity.js'
import {
  canHostVms,
  localResources,
  tartHome,
  VmHost,
  type VmHostOptions,
} from './host.js'
import { TartCli } from './tart.js'

const root = (): string =>
  mkdtempSync(path.join(process.env.MASON_TEST_ROOT ?? os.tmpdir(), 'vmhost-'))

const resources = {
  cores: 10,
  memoryMb: 64 * 1024,
  diskGb: 994,
  freeDiskGb: 290,
}

function host(
  tart = new FakeTart(),
  extra: Partial<VmHostOptions> = {},
): { tart: FakeTart; host: VmHost; dir: string } {
  const dir = root()
  return {
    tart,
    dir,
    host: new VmHost({
      dir,
      tart: tart.cli(),
      resources: () => resources,
      brew: () => true,
      sleep: async () => undefined,
      now: () => 1_000,
      ...extra,
    }),
  }
}

/**
 * An in-memory SSH server standing in for a VM's sshd: `admin`/`admin`
 * until password login is turned off, then only the key installed.
 */
class FakeSshd {
  readonly commands: string[] = []
  readonly scripts: string[] = []
  passwordOn = true
  authorized: ssh2.ParsedKey | undefined
  /** Exit code for the next script. */
  scriptCode = 0
  /** A command whose connection is dropped as it starts, as by a VM that dies. */
  dropOn: string | undefined
  /** A command that never ends. */
  hangOn: string | undefined
  private server: ssh2.Server
  port = 0

  constructor() {
    const hostKey = sshKeyPair().private
    this.server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
      client.on('authentication', (ctx) => {
        if (ctx.username !== 'admin') return ctx.reject()
        if (
          ctx.method === 'password' &&
          this.passwordOn &&
          ctx.password === 'admin'
        )
          return ctx.accept()
        if (ctx.method === 'publickey' && this.authorized != null) {
          const allowed = this.authorized
          if (
            ctx.key.algo === allowed.type &&
            ctx.key.data.equals(allowed.getPublicSSH())
          ) {
            if (ctx.signature == null) return ctx.accept()
            if (allowed.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true)
              return ctx.accept()
          }
        }
        return ctx.reject(
          this.passwordOn ? ['password', 'publickey'] : ['publickey'],
        )
      })
      client.on('ready', () => {
        client.on('session', (accept) => {
          const session = accept()
          session.on('exec', (acceptExec, _reject, info) => {
            const stream = acceptExec()
            this.commands.push(info.command)
            if (info.command === this.dropOn) {
              client.end()
              return
            }
            if (this.hangOn != null && info.command.includes(this.hangOn))
              return
            let input = ''
            stream.on('data', (chunk: Buffer) => {
              input += chunk.toString()
            })
            stream.on('end', () => {
              let code = 0
              const key = /'(ssh-ed25519 [^']+)'/.exec(info.command)?.[1]
              if (key != null) {
                const parsed = ssh2.utils.parseKey(key)
                this.authorized =
                  parsed instanceof Error
                    ? undefined
                    : (parsed as ssh2.ParsedKey)
              } else if (info.command.includes('00-mason.conf'))
                this.passwordOn = false
              else if (info.command.endsWith('bash -s')) {
                this.scripts.push(input)
                stream.write(
                  `ran ${info.command.startsWith('sudo') ? 'as root' : 'as admin'}\n`,
                )
                code = this.scriptCode
              }
              stream.exit(code)
              stream.end()
            })
          })
        })
      })
      client.on('error', () => undefined)
    })
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) =>
      this.server.listen(0, '127.0.0.1', resolve),
    )
    this.port = (this.server.address() as AddressInfo).port
  }
  close(): void {
    this.server.close()
  }
}

describe('a Mac as a VM host', () => {
  const servers: Array<{ close: () => void }> = []
  after(() => {
    for (const server of servers) server.close()
  })

  it('U2.11 reports its facts with and without Tart and Homebrew', async () => {
    const { tart, host: vmhost } = host()
    tart.foreign('dev', { os: 'darwin', cpus: 4, memoryMb: 8192 })
    tart.pulledImages.add('ghcr.io/cirruslabs/ubuntu:24.04')
    const facts = await vmhost.facts()
    assert.equal(facts.backend, 'tart')
    assert.equal(facts.tartVersion, '2.43.0')
    assert.equal(facts.brew, true)
    assert.deepEqual(
      [facts.cores, facts.freeCores, facts.memoryGb, facts.subscribableGb],
      [10, 6, 64, 58],
    )
    // 64 − 5 − 0.5 − 8 = 50.5 → 50 free, 14 kept.
    assert.deepEqual([facts.freeMemoryGb, facts.keptGb], [50, 14])
    assert.deepEqual([facts.diskGb, facts.freeDiskGb], [994, 290])
    assert.deepEqual([facts.macosGuests, facts.maxMacosGuests], [1, 2])
    assert.deepEqual(facts.vms, [
      {
        name: 'dev',
        os: 'darwin',
        cpus: 4,
        memoryMb: 8192,
        running: true,
        mason: false,
      },
    ])
    assert.equal(
      facts.images.find((image) => image.id === 'ubuntu')?.pulled,
      true,
    )

    const bare = new FakeTart()
    bare.installed = false
    const none = await host(bare, { brew: () => false }).host.facts()
    assert.deepEqual(
      [
        none.tartVersion,
        none.brew,
        none.vms,
        none.freeCores,
        none.subscribableGb,
      ],
      [null, false, [], 10, 58],
    )
    assert(none.images.every((image) => !image.pulled))
    // A host given no brew check reports none.
    const plain = new VmHost({
      dir: root(),
      tart: bare.cli(),
      resources: (): typeof resources => resources,
    })
    assert.equal((await plain.facts()).brew, false)
  })

  it("U2.24 reports no Tart, and makes or starts no VM, until the helper's softnet is in place", async () => {
    const { tart, host: vmhost } = host()
    await vmhost.create({
      name: 'mason-s1',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    await vmhost.stop('mason-s1')
    tart.softnet = false
    const facts = await vmhost.facts()
    // Its VMs are still listed, for the pools that hold them.
    assert.deepEqual(
      [facts.tartVersion, facts.vms.map((vm) => vm.name)],
      [null, ['mason-s1']],
    )
    const runs = (): number =>
      tart.lines().filter((line) => line.startsWith('run ')).length
    await assert.rejects(
      vmhost.create({
        name: 'mason-s2',
        image: 'ubuntu',
        cpus: 1,
        memoryGb: 1,
        diskGb: 20,
      }),
      /softnet is not installed: install Tart again/,
    )
    await assert.rejects(vmhost.start('mason-s1'), /softnet is not installed/)
    assert.equal(runs(), 1)
    assert(!tart.vms.has('mason-s2'))
    tart.softnet = true
    assert.equal((await vmhost.facts()).tartVersion, '2.43.0')
    assert.equal((await vmhost.start('mason-s1')).state, 'running')
    assert.equal(runs(), 2)
  })

  it('U2.12 creates a VM from an image, pulling it first, with a new MAC address, and reads its VNC server', async () => {
    const { tart, host: vmhost, dir } = host()
    const made = await vmhost.create({
      name: 'mason-pool-m1-linux-1',
      image: 'ubuntu',
      cpus: 2,
      memoryGb: 2,
      diskGb: 30,
    })
    assert.deepEqual(made, {
      name: 'mason-pool-m1-linux-1',
      state: 'running',
      os: 'linux',
      ip: '192.168.64.2',
    })
    assert.deepEqual(
      tart
        .lines()
        .filter((line) => !line.startsWith('list') && !line.startsWith('get')),
      [
        'pull ghcr.io/cirruslabs/ubuntu:24.04',
        'clone ghcr.io/cirruslabs/ubuntu:24.04 mason-pool-m1-linux-1',
        'set mason-pool-m1-linux-1 --cpu 2 --memory 2048 --disk-size 30 --random-mac',
        'run mason-pool-m1-linux-1 --no-graphics --vnc-experimental --net-softnet',
        'ip mason-pool-m1-linux-1 --wait 180',
      ],
    )
    const vm = tart.vms.get('mason-pool-m1-linux-1')!
    assert.deepEqual(
      [vm.cpus, vm.memoryMb, vm.diskGb, vm.mac],
      [2, 2048, 30, 'm1'],
    )
    assert.deepEqual(vmhost.vnc('mason-pool-m1-linux-1'), {
      port: 5900,
      password: 'pw-mason-pool-m1-linux-1',
    })
    assert.equal(
      statSync(path.join(dir, 'mason-pool-m1-linux-1.json')).mode & 0o777,
      0o600,
    )
    // A pulled image is not pulled again; a disk at the image's size is not resized.
    tart.calls.length = 0
    await vmhost.create({
      name: 'mason-b',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    assert(!tart.lines().some((line) => line.startsWith('pull')))
    assert(
      tart.lines().includes('set mason-b --cpu 1 --memory 1024 --random-mac'),
    )
    assert.deepEqual(await vmhost.get('mason-b'), {
      name: 'mason-b',
      state: 'running',
      os: 'linux',
      ip: '192.168.64.3',
    })
    assert.deepEqual(
      (await vmhost.list('mason-pool-m1-')).map((entry) => entry.name),
      ['mason-pool-m1-linux-1'],
    )
  })

  it('U2.13 snapshots a VM, replacing an earlier snapshot of that name, and starts the next from it with its key', async () => {
    const { tart, host: vmhost, dir } = host()
    await vmhost.create({
      name: 'mason-a-1',
      image: 'macos-tahoe-base',
      cpus: 2,
      memoryGb: 4,
      diskGb: 50,
    })
    assert(
      tart
        .lines()
        .some(
          (line) =>
            line ===
            'set mason-a-1 --cpu 2 --memory 4096 --random-mac --random-serial',
        ),
    )
    writeFileSync(path.join(dir, 'mason-a-1.key'), 'KEY-A', { mode: 0o600 })
    assert.deepEqual(await vmhost.snapshot('mason-a-1', 'mason-a-snap'), {
      name: 'mason-a-snap',
      diskGb: 50,
    })
    assert.equal(tart.vms.get('mason-a-1')!.state, 'stopped')
    assert.equal(await vmhost.hasSnapshot('mason-a-snap'), true)
    // A snapshot is listed as one, never as a VM; a VM is not a snapshot.
    assert.deepEqual(await vmhost.snapshots('mason-a-'), [
      { name: 'mason-a-snap', os: 'darwin', diskGb: 50, createdAt: 1_000 },
    ])
    assert.deepEqual(await vmhost.snapshots('mason-b-'), [])
    assert.deepEqual(
      (await vmhost.list('mason-a-')).map((entry) => entry.name),
      ['mason-a-1'],
    )
    assert.equal(await vmhost.hasSnapshot('mason-a-1'), false)
    await assert.rejects(
      vmhost.deleteSnapshot('mason-a-1'),
      /mason-a-1 is not a snapshot/,
    )
    await assert.rejects(
      vmhost.create({
        name: 'mason-a-9',
        from: 'mason-a-1',
        cpus: 2,
        memoryGb: 4,
        diskGb: 50,
      }),
      /mason-a-1 is not a snapshot/,
    )
    await vmhost.destroy('mason-a-1')
    assert(!tart.vms.has('mason-a-1'))
    assert(!existsSync(path.join(dir, 'mason-a-1.key')))
    const next = await vmhost.create({
      name: 'mason-a-2',
      from: 'mason-a-snap',
      cpus: 2,
      memoryGb: 4,
      diskGb: 50,
    })
    assert.equal(next.os, 'darwin')
    const clone = tart.vms.get('mason-a-2')!
    assert.equal(clone.source, 'mason-a-snap')
    assert.notEqual(clone.mac, tart.vms.get('mason-a-snap')!.mac)
    assert.notEqual(clone.serial, tart.vms.get('mason-a-snap')!.serial)
    assert.equal(readFileSync(path.join(dir, 'mason-a-2.key'), 'utf8'), 'KEY-A')
    // A second snapshot of the same name replaces the first.
    writeFileSync(path.join(dir, 'mason-a-2.key'), 'KEY-B', { mode: 0o600 })
    await vmhost.snapshot('mason-a-2', 'mason-a-snap')
    assert.equal(tart.vms.get('mason-a-snap')!.source, 'mason-a-2')
    assert.equal(
      readFileSync(path.join(dir, 'mason-a-snap.key'), 'utf8'),
      'KEY-B',
    )
    await vmhost.deleteSnapshot('mason-a-snap')
    assert.equal(await vmhost.hasSnapshot('mason-a-snap'), false)
    assert.equal(await vmhost.hasSnapshot('dev'), false)
  })

  it('U2.22 a restore holds the lock from its fit check to its clone, so a create meanwhile cannot take the room', async () => {
    const tart = new FakeTart()
    const cli = tart.cli()
    const rename = cli.rename.bind(cli)
    let racing: Promise<unknown> | undefined
    // A create asked for just as the restore sets the VM aside: it would fit
    // in the room the stopped VM left, if it got the lock before the clone.
    cli.rename = async (name: string, to: string): Promise<void> => {
      await rename(name, to)
      if (name === 'mason-m0-tm-a' && racing == null)
        racing = vmhost
          .create({
            name: 'mason-m0-tm-b',
            image: 'ubuntu',
            cpus: 8,
            memoryGb: 1,
            diskGb: 20,
          })
          .then(
            () => 'made',
            (error: unknown) => error,
          )
      // Time for that create to ask for the lock before the restore goes on.
      for (let turn = 0; turn < 20; turn++)
        await new Promise((resolve) => setImmediate(resolve))
    }
    const { host: vmhost } = host(tart, { tart: cli })
    await vmhost.create({
      name: 'mason-m0-tm-a',
      image: 'ubuntu',
      cpus: 4,
      memoryGb: 3,
      diskGb: 30,
    })
    await vmhost.snapshot('mason-m0-tm-a', 'mason-tm-m0-s1', { keep: true })
    const restored = await vmhost.restore('mason-m0-tm-a', 'mason-tm-m0-s1')
    assert.equal(restored.state, 'running')
    assert.ok((await racing) instanceof CapacityError)
    assert.equal(tart.vms.has('mason-m0-tm-b'), false)
  })

  it('U2.26 a restore that fails keeps the VM, stopped, under its own name with its key; one that runs deletes it', async () => {
    const tart = new FakeTart()
    const { host: vmhost, dir } = host(tart, { vncWaitMs: 0 })
    await vmhost.create({
      name: 'mason-m0-tm-a',
      image: 'ubuntu',
      cpus: 2,
      memoryGb: 2,
      diskGb: 30,
    })
    writeFileSync(path.join(dir, 'mason-m0-tm-a.key'), 'KEY-A', {
      mode: 0o600,
    })
    await vmhost.snapshot('mason-m0-tm-a', 'mason-tm-m0-s1', { keep: true })
    await vmhost.start('mason-m0-tm-a')
    const kept = (): void => {
      const vm = tart.vms.get('mason-m0-tm-a')!
      assert.equal(vm.source, 'ghcr.io/cirruslabs/ubuntu:24.04')
      assert.equal(vm.state, 'stopped')
      assert.equal(
        readFileSync(path.join(dir, 'mason-m0-tm-a.key'), 'utf8'),
        'KEY-A',
      )
      assert.ok(existsSync(path.join(dir, 'mason-m0-tm-a.json')))
      assert.deepEqual(
        [...tart.vms.keys()].filter((name) => name.includes('restoring')),
        [],
      )
    }
    // Its copy never shows a screen: it is deleted, and the VM put back.
    tart.printsVnc = false
    await assert.rejects(
      vmhost.restore('mason-m0-tm-a', 'mason-tm-m0-s1'),
      /did not start/,
    )
    kept()
    tart.printsVnc = true
    assert.equal((await vmhost.start('mason-m0-tm-a')).state, 'running')
    // Its snapshot is gone from Tart: the clone fails under the lock.
    const snapshot = tart.vms.get('mason-tm-m0-s1')!
    tart.vms.delete('mason-tm-m0-s1')
    await assert.rejects(
      vmhost.restore('mason-m0-tm-a', 'mason-tm-m0-s1'),
      /does not exist/,
    )
    kept()
    assert.deepEqual(
      (await vmhost.list('mason-m0-')).map((vm) => [vm.name, vm.state]),
      [['mason-m0-tm-a', 'stopped']],
    )
    // A restore the host did not live through left one aside: the next clears it.
    tart.vms.set('mason-tm-m0-s1', snapshot)
    tart.vms.set('mason-restoring-m0-tm-a', { ...snapshot })
    const restored = await vmhost.restore('mason-m0-tm-a', 'mason-tm-m0-s1')
    assert.equal(restored.state, 'running')
    assert.equal(tart.vms.get('mason-m0-tm-a')!.source, 'mason-tm-m0-s1')
    assert.deepEqual(
      [...tart.vms.keys()].filter((name) => name.includes('restoring')),
      [],
    )
    assert.equal(
      readFileSync(path.join(dir, 'mason-m0-tm-a.key'), 'utf8'),
      'KEY-A',
    )
    assert.equal(
      existsSync(path.join(dir, 'mason-restoring-m0-tm-a.json')),
      false,
    )
    // Destroying the machine takes a VM left aside with it.
    tart.vms.set('mason-restoring-m0-tm-a', { ...snapshot })
    await vmhost.destroy('mason-m0-tm-a')
    assert.deepEqual(
      [...tart.vms.keys()].filter((name) => name.endsWith('m0-tm-a')),
      [],
    )
  })

  it('a restore whose failed copy cannot be deleted answers the copy’s failure and leaves the VM aside, which destroy still finds', async () => {
    const tart = new FakeTart()
    const { host: vmhost, dir } = host(tart, { vncWaitMs: 0 })
    await vmhost.create({
      name: 'mason-m0-tm-b',
      image: 'ubuntu',
      cpus: 2,
      memoryGb: 2,
      diskGb: 30,
    })
    await vmhost.snapshot('mason-m0-tm-b', 'mason-tm-m0-s2', { keep: true })
    tart.printsVnc = false
    tart.deleteFails.add('mason-m0-tm-b')
    await assert.rejects(
      vmhost.restore('mason-m0-tm-b', 'mason-tm-m0-s2'),
      /did not start/,
    )
    // The copy stays under the name; the VM stays aside with its record.
    assert.equal(tart.vms.get('mason-m0-tm-b')!.source, 'mason-tm-m0-s2')
    assert.ok(tart.vms.has('mason-restoring-m0-tm-b'))
    assert.ok(existsSync(path.join(dir, 'mason-restoring-m0-tm-b.json')))
    // A copy with no record of its own, as when the worker stopped before
    // writing it: destroy still takes both.
    rmSync(path.join(dir, 'mason-m0-tm-b.json'), { force: true })
    tart.deleteFails.clear()
    await vmhost.destroy('mason-m0-tm-b')
    assert.deepEqual(
      [...tart.vms.keys()].filter((name) => name.endsWith('m0-tm-b')),
      [],
    )
    // With neither record, it is not this host's.
    await assert.rejects(
      vmhost.destroy('mason-m0-tm-b'),
      /This host did not make mason-m0-tm-b/,
    )
  })

  it('puts back a VM a restore set aside when the host stopped before the copy took its name', async () => {
    const tart = new FakeTart()
    const { host: vmhost, dir } = host(tart, { vncWaitMs: 0 })
    await vmhost.create({
      name: 'mason-m0-tm-c',
      image: 'ubuntu',
      cpus: 2,
      memoryGb: 2,
      diskGb: 30,
    })
    await vmhost.snapshot('mason-m0-tm-c', 'mason-tm-m0-s3', { keep: true })
    await vmhost.stop('mason-m0-tm-c')
    // As a restore leaves it when the worker stops after the set-aside and
    // the clone, before the copy's record: the VM aside, a copy unrecorded.
    const vm = tart.vms.get('mason-m0-tm-c')!
    tart.vms.delete('mason-m0-tm-c')
    tart.vms.set('mason-restoring-m0-tm-c', vm)
    renameSync(
      path.join(dir, 'mason-m0-tm-c.json'),
      path.join(dir, 'mason-restoring-m0-tm-c.json'),
    )
    tart.vms.set('mason-m0-tm-c', {
      ...vm,
      source: 'mason-tm-m0-s3',
      mac: '7e:00:00:00:00:99',
    })
    assert.deepEqual(await vmhost.get('mason-m0-tm-c'), {
      name: 'mason-m0-tm-c',
      state: 'stopped',
      os: 'linux',
    })
    assert.equal(tart.vms.get('mason-m0-tm-c')!.mac, vm.mac)
    assert.equal(tart.vms.has('mason-restoring-m0-tm-c'), false)
    assert.ok(existsSync(path.join(dir, 'mason-m0-tm-c.json')))
    assert.equal(
      existsSync(path.join(dir, 'mason-restoring-m0-tm-c.json')),
      false,
    )
    // Without the copy, a restore finds the VM too.
    tart.vms.delete('mason-m0-tm-c')
    tart.vms.set('mason-restoring-m0-tm-c', vm)
    renameSync(
      path.join(dir, 'mason-m0-tm-c.json'),
      path.join(dir, 'mason-restoring-m0-tm-c.json'),
    )
    const restored = await vmhost.restore('mason-m0-tm-c', 'mason-tm-m0-s3')
    assert.equal(restored.state, 'running')
    assert.equal(tart.vms.has('mason-restoring-m0-tm-c'), false)
  })

  it('U2.23 a VM that stopped itself starts with a new screen: one that never shows fails as not started', async () => {
    const tart = new FakeTart()
    const { host: vmhost } = host(tart, { vncWaitMs: 0 })
    await vmhost.create({
      name: 'mason-m0-tm-v',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    assert.ok(vmhost.vnc('mason-m0-tm-v').port > 0)
    // Shut down from inside the guest: the host never stopped it.
    tart.vms.get('mason-m0-tm-v')!.state = 'stopped'
    tart.printsVnc = false
    await assert.rejects(vmhost.start('mason-m0-tm-v'), /did not start/)
  })

  it('U2.20 starts a stopped VM again if it fits, and restores one from its snapshot under its own name, size and key', async () => {
    const { tart, host: vmhost, dir } = host()
    await vmhost.create({
      name: 'mason-m0-tm-a',
      image: 'ubuntu',
      cpus: 4,
      memoryGb: 3,
      diskGb: 30,
    })
    writeFileSync(path.join(dir, 'mason-m0-tm-a.key'), 'KEY-A', {
      mode: 0o600,
    })
    await vmhost.snapshot('mason-m0-tm-a', 'mason-tm-m0-s1', { keep: true })
    assert.equal(tart.vms.get('mason-m0-tm-a')!.state, 'stopped')
    // While it is stopped another VM takes its cores: it cannot start.
    await vmhost.create({
      name: 'mason-m0-tm-b',
      image: 'ubuntu',
      cpus: 8,
      memoryGb: 1,
      diskGb: 20,
    })
    await assert.rejects(vmhost.start('mason-m0-tm-a'), CapacityError)
    // Nor can it be restored, and it is left as it was.
    await assert.rejects(
      vmhost.restore('mason-m0-tm-a', 'mason-tm-m0-s1'),
      CapacityError,
    )
    assert.equal(tart.vms.get('mason-m0-tm-a')!.state, 'stopped')
    await vmhost.destroy('mason-m0-tm-b')
    const started = await vmhost.start('mason-m0-tm-a')
    assert.equal(started.state, 'running')
    assert.equal(tart.vms.get('mason-m0-tm-a')!.state, 'running')
    // A running VM is answered as it is.
    assert.equal((await vmhost.start('mason-m0-tm-a')).state, 'running')
    await assert.rejects(vmhost.start('mason-tm-m0-s1'), /is a snapshot/)
    const mac = tart.vms.get('mason-m0-tm-a')!.mac
    const restored = await vmhost.restore('mason-m0-tm-a', 'mason-tm-m0-s1')
    assert.deepEqual(
      [restored.name, restored.state, restored.os],
      ['mason-m0-tm-a', 'running', 'linux'],
    )
    const vm = tart.vms.get('mason-m0-tm-a')!
    assert.equal(vm.source, 'mason-tm-m0-s1')
    assert.notEqual(vm.mac, mac)
    assert.ok(
      tart
        .lines()
        .includes('set mason-m0-tm-a --cpu 4 --memory 3072 --random-mac'),
    )
    assert.equal(
      readFileSync(path.join(dir, 'mason-m0-tm-a.key'), 'utf8'),
      'KEY-A',
    )
    await assert.rejects(
      vmhost.restore('mason-m0-tm-a', 'mason-m0-tm-a'),
      /mason-m0-tm-a is not a snapshot/,
    )
    await assert.rejects(
      vmhost.restore('mason-tm-m0-s1', 'mason-tm-m0-s1'),
      /is a snapshot/,
    )
    // Gone from Tart under it: it cannot start.
    tart.vms.delete('mason-m0-tm-a')
    await assert.rejects(vmhost.start('mason-m0-tm-a'), /is missing/)
  })

  it('U2.14 refuses what does not fit, and of two creates racing for the last cores one wins', async () => {
    const { tart, host: vmhost } = host()
    tart.foreign('dev', { os: 'darwin', cpus: 6, memoryMb: 8192 })
    const make = (name: string, cpus: number): Promise<unknown> =>
      vmhost.create({ name, image: 'ubuntu', cpus, memoryGb: 1, diskGb: 20 })
    const results = await Promise.allSettled([
      make('mason-r1', 3),
      make('mason-r2', 3),
    ])
    assert.deepEqual(results.map((result) => result.status).sort(), [
      'fulfilled',
      'rejected',
    ])
    const refused = results.find(
      (result) => result.status === 'rejected',
    ) as PromiseRejectedResult
    assert(refused.reason instanceof CapacityError)
    assert.match(
      refused.reason.message,
      /3 vCPUs do not fit: 1 of 10 cores are free/,
    )
    await assert.rejects(
      make('mason-r3', 1).then(() => make('mason-r4', 1)),
      CapacityError,
    )
    await assert.rejects(
      vmhost.create({
        name: 'mason-m',
        image: 'macos-tahoe-base',
        cpus: 0,
        memoryGb: 60,
        diskGb: 50,
      }),
      /memory does not fit/,
    )
    // The refused VM was never cloned.
    assert.equal(
      ['mason-r1', 'mason-r2'].filter((name) => tart.vms.has(name)).length,
      1,
    )
  })

  it('U2.15 refuses names and sources that are not Mason’s, and cleans up a VM that never started', async () => {
    const { tart, host: vmhost, dir } = host(undefined, { vncWaitMs: 0 })
    tart.foreign('dev', { os: 'linux' })
    await assert.rejects(
      vmhost.create({
        name: 'dev2',
        image: 'ubuntu',
        cpus: 1,
        memoryGb: 1,
        diskGb: 20,
      }),
      /not a Mason VM name/,
    )
    await assert.rejects(
      vmhost.create({ name: 'mason-x', cpus: 1, memoryGb: 1, diskGb: 20 }),
      /an image or a snapshot/,
    )
    await assert.rejects(
      vmhost.create({
        name: 'mason-x',
        image: 'windows',
        cpus: 1,
        memoryGb: 1,
        diskGb: 20,
      }),
      /not a Tart image/,
    )
    await assert.rejects(vmhost.pull('windows'), /not a Tart image/)
    await assert.rejects(
      vmhost.create({
        name: 'mason-x',
        from: 'dev',
        cpus: 1,
        memoryGb: 1,
        diskGb: 20,
      }),
      /not a Mason VM/,
    )
    await assert.rejects(vmhost.destroy('dev'), /not a Mason VM/)
    await assert.rejects(vmhost.get('mason-unknown'), /did not make/)
    await assert.rejects(vmhost.snapshot('dev', 'mason-s'), /not a Mason VM/)
    tart.printsVnc = false
    await assert.rejects(
      vmhost.create({
        name: 'mason-x',
        image: 'ubuntu',
        cpus: 1,
        memoryGb: 1,
        diskGb: 20,
      }),
      /mason-x did not start/,
    )
    assert(!tart.vms.has('mason-x'))
    assert(!existsSync(path.join(dir, 'mason-x.json')))
    tart.printsVnc = true
    await vmhost.create({
      name: 'mason-x',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    await assert.rejects(
      vmhost.create({
        name: 'mason-x',
        image: 'ubuntu',
        cpus: 1,
        memoryGb: 1,
        diskGb: 20,
      }),
      /already exists/,
    )
    await assert.rejects(
      vmhost.snapshot('mason-x', 'bad name'),
      /not a Mason snapshot name/,
    )
    // A VM stopped outside Mason reads as stopped; one deleted, as missing.
    tart.vms.get('mason-x')!.state = 'stopped'
    assert.equal((await vmhost.get('mason-x')).state, 'stopped')
    await vmhost.stop('mason-x')
    assert.throws(() => vmhost.vnc('mason-x'), /no VNC server/)
    tart.vms.delete('mason-x')
    assert.equal((await vmhost.get('mason-x')).state, 'missing')
    await vmhost.destroy('mason-x')
  })

  it('U2.16 tunnels to its own VMs’ ports and VNC servers, and to nothing else', async () => {
    const { tart, host: vmhost } = host()
    const echo: Server = createServer((socket) => socket.pipe(socket))
    servers.push(echo)
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve))
    const port = (echo.address() as AddressInfo).port
    tart.vncPort = port
    await vmhost.create({
      name: 'mason-t',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    tart.vms.get('mason-t')!.ip = '127.0.0.1'
    for (const vnc of [false, true]) {
      const stream = await vmhost.tunnel('mason-t', port, vnc)
      const answer = new Promise<string>((resolve) =>
        stream.once('data', (chunk: Buffer) => resolve(chunk.toString())),
      )
      stream.write('hello')
      assert.equal(await answer, 'hello')
      stream.destroy()
    }
    tart.foreign('dev', { os: 'linux', ip: '127.0.0.1' })
    await assert.rejects(vmhost.tunnel('dev', port), /not a Mason VM/)
    await assert.rejects(vmhost.tunnel('mason-t', 70000), /Invalid port/)
    await assert.rejects(vmhost.tunnel('mason-t', 1), /ECONNREFUSED/)
  })

  it('U2.17 provisions over SSH: the image password once to install a key and turn password login off, then the key, with and without sudo', async () => {
    const sshd = new FakeSshd()
    await sshd.listen()
    servers.push(sshd)
    const { host: vmhost, dir } = host(undefined, {
      ssh: { port: sshd.port, host: () => '127.0.0.1', attempts: 3 },
    })
    await vmhost.create({
      name: 'mason-p',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    const result = await vmhost.provision('mason-p', 'echo hello\n', {
      asRoot: true,
    })
    assert.deepEqual(result, { code: 0, output: 'ran as root\n' })
    assert.equal(sshd.passwordOn, false)
    assert.match(
      sshd.commands[0]!,
      /^mkdir -p ~\/\.ssh .*>> ~\/\.ssh\/authorized_keys/,
    )
    assert.match(
      sshd.commands[1]!,
      /^sudo -n sh -c 'printf "PasswordAuthentication no\\nKbdInteractiveAuthentication no\\n" > \/etc\/ssh\/sshd_config\.d\/00-mason\.conf && \(systemctl reload ssh/,
    )
    assert.equal(sshd.commands[2], 'sudo -n bash -s')
    assert.deepEqual(sshd.scripts, ['echo hello\n'])
    assert.equal(statSync(path.join(dir, 'mason-p.key')).mode & 0o777, 0o600)
    // Later: the key, since the password is refused now.
    sshd.scriptCode = 3
    assert.deepEqual(await vmhost.provision('mason-p', 'exit 3\n'), {
      code: 3,
      output: 'ran as admin\n',
    })
    assert.equal(sshd.commands.at(-1), 'bash -s')
    assert.equal(sshd.commands.length, 4)
  })

  it('installs a key it can log in with when the generator first writes an unreadable one', async () => {
    const sshd = new FakeSshd()
    await sshd.listen()
    servers.push(sshd)
    const { host: vmhost } = host(undefined, {
      ssh: { port: sshd.port, host: () => '127.0.0.1', attempts: 2 },
    })
    await vmhost.create({
      name: 'mason-k',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    // One of the generator's own bad pairs: about one in 256.
    const real = ssh2.utils.generateKeyPairSync
    let bad = real('ed25519')
    while (!(ssh2.utils.parseKey(bad.private) instanceof Error))
      bad = real('ed25519')
    // The next is made before the stub: another of its own may be bad too.
    const next = sshKeyPair()
    let calls = 0
    ssh2.utils.generateKeyPairSync = ((): ReturnType<typeof real> =>
      calls++ === 0 ? bad : next) as typeof real
    try {
      assert.deepEqual(await vmhost.provision('mason-k', 'true\n'), {
        code: 0,
        output: 'ran as admin\n',
      })
    } finally {
      ssh2.utils.generateKeyPairSync = real
    }
    assert.equal(calls, 2)
    assert.equal(sshd.passwordOn, false)
  })

  it('U2.18 restarts sshd the macOS way, and gives up on a login that is refused or never answers', async () => {
    const sshd = new FakeSshd()
    await sshd.listen()
    servers.push(sshd)
    const { host: vmhost } = host(undefined, {
      ssh: { port: sshd.port, host: () => '127.0.0.1', attempts: 2 },
    })
    await vmhost.create({
      name: 'mason-mac',
      image: 'macos-tahoe-base',
      cpus: 2,
      memoryGb: 4,
      diskGb: 50,
    })
    await vmhost.provision('mason-mac', 'true\n')
    assert.match(
      sshd.commands[1]!,
      /&& launchctl kickstart -k system\/com\.openssh\.sshd'$/,
    )
    // Its key gone, the VM refuses the password: no retrying a refusal.
    const locked = host(undefined, {
      ssh: { port: sshd.port, host: () => '127.0.0.1', attempts: 5 },
    })
    await locked.host.create({
      name: 'mason-l',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    await assert.rejects(
      locked.host.provision('mason-l', 'true\n'),
      /Could not log in to 127\.0\.0\.1: .*authentication/i,
    )
    const closed = host(undefined, {
      ssh: { port: 1, host: () => '127.0.0.1', attempts: 2 },
    })
    await closed.host.create({
      name: 'mason-c',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    await assert.rejects(
      closed.host.provision('mason-c', 'true\n'),
      /Could not log in to 127\.0\.0\.1: .*ECONNREFUSED/,
    )
  })

  it('U2.21 survives an sshd that takes the connection but never answers, and one that drops mid-script', async () => {
    // A booting macOS guest: the port is open, the banner never comes. The
    // handshake times out, then ssh2 reports the lost connection as well.
    const silent = createServer(() => undefined)
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    const silentPort = (silent.address() as AddressInfo).port
    try {
      const mute = host(undefined, {
        ssh: {
          port: silentPort,
          host: () => '127.0.0.1',
          attempts: 2,
          connectTimeoutMs: 100,
        },
      })
      await mute.host.create({
        name: 'mason-s',
        image: 'ubuntu',
        cpus: 1,
        memoryGb: 1,
        diskGb: 20,
      })
      await assert.rejects(
        mute.host.provision('mason-s', 'true\n'),
        /Could not log in to 127\.0\.0\.1: Timed out while waiting for handshake/,
      )
      // Let the second error land: nothing may be left to throw it.
      await new Promise((resolve) => setTimeout(resolve, 50))
    } finally {
      silent.close()
    }
    const sshd = new FakeSshd()
    await sshd.listen()
    servers.push(sshd)
    const { host: vmhost } = host(undefined, {
      ssh: { port: sshd.port, host: () => '127.0.0.1', attempts: 2 },
    })
    await vmhost.create({
      name: 'mason-d',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    sshd.dropOn = 'bash -s'
    await assert.rejects(
      vmhost.provision('mason-d', 'sleep 60\n'),
      /The SSH connection closed before the script ended/,
    )
  })

  it('lets a process exit after the VM it ran scripts in is gone without closing its side', async function () {
    this.timeout(60_000)
    const sshd = new FakeSshd()
    await sshd.listen()
    const vm = new SilentPeer(sshd.port)
    await vm.listen()
    servers.push(sshd, vm)
    // As src/test/vmHostExit.ts under tsx, or its compiled file.
    const here = fileURLToPath(import.meta.url)
    const ext = path.extname(here)
    const child = spawn(
      process.execPath,
      [
        ...(ext === '.ts' ? ['--import', 'tsx'] : []),
        path.join(path.dirname(here), '..', 'test', `vmHostExit${ext}`),
        root(),
        String(vm.port),
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    let hung = false
    let timer: NodeJS.Timeout | undefined
    let out = ''
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString()
      timer ??= setTimeout(() => {
        hung = true
        child.kill('SIGKILL')
      }, 5000)
    })
    const code = await new Promise<number | null>((resolve) =>
      child.once('close', resolve),
    )
    clearTimeout(timer)
    assert.equal(out, 'deleted\n')
    assert.equal(hung, false, 'still running 5 s after its VM was deleted')
    assert.equal(code, 0)
    // The first login, then a connection for each script.
    assert.equal(vm.connections, 3)
  })

  it('ends a running script and a login when it closes, and starts no other', async () => {
    const made = async (port: number): Promise<VmHost> => {
      const { host: vmhost } = host(undefined, {
        ssh: { port, host: () => '127.0.0.1', attempts: 5 },
      })
      await vmhost.create({
        name: 'mason-x',
        image: 'ubuntu',
        cpus: 1,
        memoryGb: 1,
        diskGb: 20,
      })
      return vmhost
    }
    const until = async (check: () => boolean): Promise<void> => {
      while (!check()) await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const sshd = new FakeSshd()
    await sshd.listen()
    const vm = new SilentPeer(sshd.port)
    await vm.listen()
    servers.push(sshd, vm)
    sshd.hangOn = 'bash -s'
    const running = await made(vm.port)
    const script = assert.rejects(
      running.provision('mason-x', 'sleep 60\n'),
      /The SSH connection closed before the script ended/,
    )
    await until(() => sshd.commands.includes('bash -s'))
    running.close()
    await script
    await vm.released()
    await assert.rejects(
      running.provision('mason-x', 'true\n'),
      /Mason is stopping/,
    )
    assert.equal(vm.connections, 2)
    // A VM still booting: the port is open and nothing answers.
    let logins = 0
    const silent = createServer((socket) => {
      logins++
      socket.on('error', () => undefined)
    })
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    servers.push(silent)
    const booting = await made((silent.address() as AddressInfo).port)
    const login = assert.rejects(
      booting.provision('mason-x', 'true\n'),
      /Mason is stopping/,
    )
    await until(() => logins === 1)
    booting.close()
    await login
    assert.equal(logins, 1)
  })

  it('turns password login off on the next script when a stop cut that short', async () => {
    const sshd = new FakeSshd()
    await sshd.listen()
    servers.push(sshd)
    const {
      host: vmhost,
      tart,
      dir,
    } = host(undefined, {
      ssh: { port: sshd.port, host: () => '127.0.0.1', attempts: 5 },
    })
    await vmhost.create({
      name: 'mason-k',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    const off = (): string[] =>
      sshd.commands.filter((command) =>
        command.includes('PasswordAuthentication no'),
      )
    sshd.hangOn = 'PasswordAuthentication no'
    const cut = assert.rejects(
      vmhost.provision('mason-k', 'true\n'),
      /The SSH connection closed before the script ended/,
    )
    while (off().length === 0)
      await new Promise((resolve) => setTimeout(resolve, 5))
    vmhost.close()
    await cut
    sshd.hangOn = undefined
    const { host: next } = host(tart, {
      dir,
      ssh: { port: sshd.port, host: () => '127.0.0.1', attempts: 5 },
    })
    assert.equal((await next.provision('mason-k', 'true\n')).code, 0)
    assert.equal(off().length, 2)
    await next.provision('mason-k', 'true\n')
    assert.equal(off().length, 2)
  })

  it('ends a script whose VM closed its side while input is still queued', async () => {
    const sshd = new FakeSshd()
    await sshd.listen()
    sshd.hangOn = 'bash -s'
    // The way to the VM, which stops taking bytes and ends its side once
    // the script is on its way.
    let way: Socket | undefined
    const vm = createServer({ allowHalfOpen: true }, (socket) => {
      let taken = 0
      const up = connect(sshd.port, '127.0.0.1')
      for (const side of [socket, up]) side.on('error', () => undefined)
      socket.on('data', (data) => {
        up.write(data)
        taken += data.length
        if (taken < 100_000 || way != null) return
        way = socket
        socket.pause()
        socket.end()
      })
      socket.on('end', () => socket.destroy())
      up.on('data', (data) => socket.write(data))
      socket.on('close', () => up.destroy())
    })
    await new Promise<void>((resolve) => vm.listen(0, '127.0.0.1', resolve))
    servers.push(sshd, vm)
    const { host: vmhost } = host(undefined, {
      ssh: {
        port: (vm.address() as AddressInfo).port,
        host: () => '127.0.0.1',
        attempts: 5,
      },
    })
    await vmhost.create({
      name: 'mason-q',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    const cut = assert.rejects(
      vmhost.provision('mason-q', 'x'.repeat(1_000_000)),
      /The SSH connection closed before the script ended/,
    )
    while (way == null) await new Promise((resolve) => setTimeout(resolve, 5))
    await new Promise((resolve) => setTimeout(resolve, 200))
    vmhost.close()
    try {
      await Promise.race([
        cut,
        new Promise((_resolve, reject) => {
          setTimeout(
            () => reject(new Error('The script is still open')),
            5_000,
          ).unref()
        }),
      ])
    } finally {
      way.destroy()
    }
  })

  it('installs one key for scripts that start together on a new VM', async () => {
    const sshd = new FakeSshd()
    await sshd.listen()
    servers.push(sshd)
    const { host: vmhost } = host(undefined, {
      ssh: { port: sshd.port, host: () => '127.0.0.1', attempts: 5 },
    })
    await vmhost.create({
      name: 'mason-t',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    const results = await Promise.all([
      vmhost.provision('mason-t', 'one\n'),
      vmhost.provision('mason-t', 'two\n'),
    ])
    assert.deepEqual(
      results.map((result) => result.code),
      [0, 0],
    )
    assert.deepEqual([...sshd.scripts].sort(), ['one\n', 'two\n'])
    assert.equal(
      sshd.commands.filter((command) => command.includes('authorized_keys'))
        .length,
      1,
    )
  })

  it('dials nothing for a caller that gave up already', async () => {
    let made = 0
    const vnc = createServer((socket) => {
      made++
      socket.destroy()
    })
    await new Promise<void>((resolve) => vnc.listen(0, '127.0.0.1', resolve))
    servers.push(vnc)
    const { tart, host: vmhost } = host()
    tart.vncPort = (vnc.address() as AddressInfo).port
    await vmhost.create({
      name: 'mason-g',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    await assert.rejects(
      vmhost.tunnel('mason-g', 0, true, AbortSignal.abort()),
      { name: 'AbortError' },
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(made, 0)
  })

  it('ends the wait for a VM’s address when it closes', async () => {
    const tart = new FakeTart()
    // `tart ip --wait` of a VM with no address yet ends only when killed.
    let waiting = false
    let booting = false
    const cli = new TartCli({
      run: async (program, args, options): ReturnType<SystemRun> => {
        if (!booting || args[0] !== 'ip')
          return await tart.run(program, args, options)
        waiting = true
        return await new Promise((resolve) =>
          options?.signal?.addEventListener('abort', () =>
            resolve({ code: 127, stdout: '', stderr: '' }),
          ),
        )
      },
      program: (): string => 'tart',
      spawn: tart.spawn,
      sleep: async (): Promise<void> => undefined,
      softnet: (): boolean => true,
    })
    const { host: vmhost } = host(tart, { tart: cli })
    await vmhost.create({
      name: 'mason-w',
      image: 'ubuntu',
      cpus: 1,
      memoryGb: 1,
      diskGb: 20,
    })
    booting = true
    const provision = assert.rejects(
      vmhost.provision('mason-w', 'true\n'),
      /Mason is stopping/,
    )
    while (!waiting) await new Promise((resolve) => setTimeout(resolve, 5))
    vmhost.close()
    await provision
  })

  it('U2.19 reads this computer’s cores, memory and disk under Tart’s home', () => {
    const local = localResources(path.join(root(), 'not', 'yet'))
    assert.equal(local.cores, os.availableParallelism())
    assert(local.memoryMb > 1024 && local.diskGb > 0 && local.freeDiskGb > 0)
    assert.match(tartHome(), /\.tart$|TART/)
  })

  it('U3.10 hosts VMs only on a Mac with Apple silicon that is not itself a VM', () => {
    assert.equal(
      canHostVms('linux', 'arm64', () => false),
      false,
    )
    assert.equal(
      canHostVms('darwin', 'x64', () => false),
      false,
    )
    assert.equal(
      canHostVms('darwin', 'arm64', () => true),
      false,
    )
    assert.equal(
      canHostVms('darwin', 'arm64', () => false),
      true,
    )
    // A sysctl that cannot answer does not stop a Mac hosting.
    assert.equal(
      canHostVms('darwin', 'arm64', () => {
        throw new Error('sysctl: unknown oid')
      }),
      true,
    )
    assert.equal(typeof canHostVms(), 'boolean')
  })
})
