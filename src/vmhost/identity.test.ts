import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import { WorkerRuntime } from '../worker/stage.js'
import { LINUX_IDENTITY_RESET } from './identity.js'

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

function reset(dir: string): { code: number | null; stderr: string } {
  const result = spawnSync('/bin/bash', ['-c', LINUX_IDENTITY_RESET], {
    env: {
      MASON_IDENTITY_ROOT: dir,
      PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin`,
    },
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
    assert(!existsSync(path.join(dir, 'var/lib/dbus/machine-id')))
    assert(!existsSync(path.join(dir, 'etc/ssh/ssh_host_ed25519_key')))
  })

  it('U4.13 fails while the machine ID is still set', () => {
    const dir = guest()
    cloudInit(dir, undefined)
    const result = reset(dir)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /The machine ID is still set/)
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
      removed: ['identity.key'],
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
})
