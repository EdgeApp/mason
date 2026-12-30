import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import { linuxIdentityReset, WorkerRuntime } from '../worker/stage.js'
import {
  cloneIdentity,
  LINUX_IDENTITY_RESET,
  MACOS_BEFORE_COPY,
  MACOS_UPDATE_PROMPTS_OFF,
} from './identity.js'

const root = (): string =>
  mkdtempSync(
    path.join(process.env.MASON_TEST_ROOT ?? os.tmpdir(), 'identity-'),
  )

/** A guest's files: a machine ID, D-Bus's copy and an SSH host key. */
function guest(): string {
  const dir = root()
  for (const sub of ['etc/ssh', 'var/lib/dbus', 'bin'])
    mkdirSync(path.join(dir, sub), { recursive: true })
  writeFileSync(path.join(dir, 'etc/machine-id'), 'b0c1d2e3f4\n')
  writeFileSync(path.join(dir, 'var/lib/dbus/machine-id'), 'b0c1d2e3f4\n')
  writeFileSync(path.join(dir, 'etc/ssh/ssh_host_ed25519_key'), 'KEY')
  return dir
}

/** A `cloud-init` on the guest's PATH that records its arguments and writes `machineId`. */
function cloudInit(dir: string, machineId: string | undefined): void {
  const write =
    machineId == null
      ? ''
      : `printf '%s\\n' '${machineId}' > "$MASON_IDENTITY_ROOT/etc/machine-id"`
  writeFileSync(
    path.join(dir, 'bin/cloud-init'),
    `#!/bin/sh\necho "$@" > "$MASON_IDENTITY_ROOT/cloud-init.args"\n${write}\n`,
    { mode: 0o755 },
  )
}

/**
 * A PATH of the guest's `bin` and only the host programs the reset uses, so
 * a host that has its own cloud-init (CI's Ubuntu runner) never runs it. Its
 * `sync` writes the machine ID it finds to `synced`: the host's own would
 * wait for everything any process on the host has yet to write.
 */
function guestPath(dir: string): string {
  const tools = path.join(dir, 'tools')
  mkdirSync(tools, { recursive: true })
  writeFileSync(
    path.join(tools, 'sync'),
    '#!/bin/sh\ncat "$MASON_IDENTITY_ROOT/etc/machine-id" > "$MASON_IDENTITY_ROOT/synced"\n',
    { mode: 0o755 },
  )
  for (const tool of ['cat', 'rm']) {
    const found = ['/bin', '/usr/bin']
      .map((bin) => path.join(bin, tool))
      .find((file) => existsSync(file))
    if (found == null) throw new Error(`No ${tool} on this host`)
    if (!existsSync(path.join(tools, tool)))
      symlinkSync(found, path.join(tools, tool))
  }
  return `${path.join(dir, 'bin')}:${tools}`
}

function reset(dir: string): { code: number | null; stderr: string } {
  const result = spawnSync('/bin/bash', ['-c', LINUX_IDENTITY_RESET], {
    env: {
      MASON_IDENTITY_ROOT: dir,
      PATH: guestPath(dir),
    },
    // No stdin: bash reads ~/.bashrc when its stdin is a socket.
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  })
  return { code: result.status, stderr: result.stderr }
}

const read = (dir: string, file: string): string =>
  readFileSync(path.join(dir, file), 'utf8')

describe('Clone identity', () => {
  it('U4.11 without cloud-init empties the machine ID and drops D-Bus’s copy, keeping the host keys', () => {
    const dir = guest()
    assert.deepEqual(reset(dir), { code: 0, stderr: '' })
    assert.equal(read(dir, 'etc/machine-id'), '')
    assert(!existsSync(path.join(dir, 'var/lib/dbus/machine-id')))
    assert(existsSync(path.join(dir, 'etc/ssh/ssh_host_ed25519_key')))
    // Written to disk, already cleared, before the VM is powered off.
    assert.equal(read(dir, 'synced'), '')
    assert.match(LINUX_IDENTITY_RESET, /\nsync\n$/)
  })

  it('U4.12 with cloud-init runs its clean and removes the host keys it makes again', () => {
    const dir = guest()
    cloudInit(dir, 'uninitialized')
    assert.deepEqual(reset(dir), { code: 0, stderr: '' })
    assert.equal(
      read(dir, 'cloud-init.args').trim(),
      'clean --logs --machine-id',
    )
    assert.equal(read(dir, 'etc/machine-id').trim(), 'uninitialized')
    assert.equal(read(dir, 'synced').trim(), 'uninitialized')
    assert(!existsSync(path.join(dir, 'var/lib/dbus/machine-id')))
    assert(!existsSync(path.join(dir, 'etc/ssh/ssh_host_ed25519_key')))
  })

  it('U4.13 fails while the machine ID is still set', () => {
    const dir = guest()
    cloudInit(dir, undefined)
    const result = reset(dir)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /The machine ID is still set/)
    assert(!existsSync(path.join(dir, 'synced')))
  })

  it('U4.14 node.scrub with clone reports the machine ID removed, or remaining when the reset failed; without clone it is not touched', () => {
    let answer: { ok: boolean; output: string } | undefined = {
      ok: true,
      output: '',
    }
    let calls = 0
    const dir = root()
    const runtime = new WorkerRuntime({
      dir,
      db: new DatabaseSync(path.join(dir, 'worker.sqlite')),
      version: '2.5.0',
      link: (): undefined => undefined,
      assignment: (): undefined => undefined,
      helperSocket: path.join(dir, 'helper.sock'),
      helperWatchMs: 60_000,
      vmHost: null,
      identityReset: (): { ok: boolean; output: string } | undefined => {
        calls++
        return answer
      },
    })
    writeFileSync(path.join(dir, 'identity.key'), 'x')
    assert.deepEqual(runtime.scrub(), {
      removed: [path.join(dir, 'identity.key')],
      remaining: [],
    })
    assert.equal(calls, 0)
    assert.deepEqual(runtime.scrub({ clone: true }), {
      removed: ['machine-id'],
      remaining: [],
    })
    answer = { ok: false, output: 'Permission denied' }
    assert.deepEqual(runtime.scrub({ clone: true }), {
      removed: [],
      remaining: ['machine-id'],
    })
    // A macOS guest has no machine ID to clear.
    answer = undefined
    assert.deepEqual(runtime.scrub({ clone: true }), {
      removed: [],
      remaining: [],
    })
    assert.equal(calls, 3)
  })

  it('U4.23 a worker that is not root leaves the machine ID to the master, so its scrub neither removes nor keeps it', () => {
    // Mason's service runs as a service user: the reset is not tried.
    assert.equal(linuxIdentityReset('linux', 1001), undefined)
    assert.equal(linuxIdentityReset('darwin', 0), undefined)
    const dir = root()
    const runtime = new WorkerRuntime({
      dir,
      db: new DatabaseSync(path.join(dir, 'worker.sqlite')),
      version: '2.5.0',
      link: (): undefined => undefined,
      assignment: (): undefined => undefined,
      helperSocket: path.join(dir, 'helper.sock'),
      helperWatchMs: 60_000,
      vmHost: null,
      identityReset: (): { ok: boolean; output: string } | undefined =>
        linuxIdentityReset('linux', 1001),
    })
    assert.deepEqual(runtime.scrub({ clone: true }), {
      removed: [],
      remaining: [],
    })
  })

  it('U4.17 gives a Linux clone a new machine ID and its name as host name, on /etc/hosts too', () => {
    const dir = guest()
    writeFileSync(
      path.join(dir, 'etc/hosts'),
      '127.0.0.1 localhost\n127.0.1.1 ubuntu\n::1 ip6-localhost\n',
    )
    const name = 'mason-pool-2aff45d3c6-linux-local-28'
    const run = (): { code: number | null; stderr: string } => {
      const result = spawnSync(
        '/bin/bash',
        ['-c', cloneIdentity('linux', name)],
        {
          env: { MASON_IDENTITY_ROOT: dir, PATH: '/usr/bin:/bin' },
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
        },
      )
      return { code: result.status, stderr: result.stderr }
    }
    assert.deepEqual(run(), { code: 0, stderr: '' })
    const first = read(dir, 'etc/machine-id')
    assert.match(first, /^[0-9a-f]{32}\n$/)
    assert.notEqual(first, 'b0c1d2e3f4\n')
    assert(!existsSync(path.join(dir, 'var/lib/dbus/machine-id')))
    assert.equal(read(dir, 'etc/hostname'), `${name}\n`)
    assert.equal(
      read(dir, 'etc/hosts'),
      `127.0.0.1 localhost\n::1 ip6-localhost\n127.0.1.1 ${name}\n`,
    )
    // Each run is a new machine; the hosts line is not repeated.
    assert.deepEqual(run(), { code: 0, stderr: '' })
    assert.notEqual(read(dir, 'etc/machine-id'), first)
    assert.equal(
      read(dir, 'etc/hosts')
        .split('\n')
        .filter((line) => /^127\.0\.1\.1 /.test(line)).length,
      1,
    )
    assert(!existsSync(path.join(dir, 'etc/hosts.mason')))
    assert(!existsSync(path.join(dir, 'etc/machine-id.mason')))
  })

  it('U4.18 names a macOS clone with scutil, cuts a long name to 63 characters, and names nothing it cannot', () => {
    const mac = cloneIdentity('darwin', 'mason-pool-2aff45d3c6-mac-local-27')
    assert.match(mac, /for key in HostName LocalHostName ComputerName; do/)
    assert.match(
      mac,
      /sudo -n scutil --set "\$key" 'mason-pool-2aff45d3c6-mac-local-27'/,
    )
    const long = `${'a'.repeat(62)}-b`
    assert.match(
      cloneIdentity('darwin', long),
      new RegExp(`'${'a'.repeat(62)}'`),
    )
    assert.equal(cloneIdentity('darwin', "x'; rm -rf /"), 'true\n')
    // The update pane's setting is cleared; Setup Assistant is never quit,
    // which would log the user out mid-login.
    assert.match(
      MACOS_UPDATE_PROMPTS_OFF,
      /^defaults delete com\.apple\.loginwindow MiniBuddyLaunch 2>\/dev\/null \|\| true$/m,
    )
    assert.doesNotMatch(MACOS_UPDATE_PROMPTS_OFF, /pkill|killall/)
    // Just before the copy, Setup Assistant is quit and loginwindow's list
    // of apps to reopen at login goes, so no clone reopens it.
    assert.ok(MACOS_BEFORE_COPY.startsWith(MACOS_UPDATE_PROMPTS_OFF))
    assert.match(MACOS_BEFORE_COPY, /^if pkill -x 'Setup Assistant' /m)
    assert.match(
      MACOS_BEFORE_COPY,
      /^rm -f "\$HOME\/Library\/Group Containers\/group\.com\.apple\.loginwindow\.persistent-apps\/persistantApps"$/m,
    )
    // The VM is stopped right after, so the changes are on its disk first.
    assert.match(MACOS_BEFORE_COPY, /\nsync\n$/)
    const linux = cloneIdentity('linux', 'bad name')
    assert.match(linux, /machine-id/)
    assert.doesNotMatch(linux, /hostname/)
  })
})
