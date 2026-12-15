import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'mocha'
import { groupExec } from './exec.js'

const root = (): string =>
  mkdtempSync(
    path.join(process.env.MASON_TEST_ROOT ?? os.tmpdir(), 'apple-exec-'),
  )

/**
 * Whether a process is still running. A killed process whose parent has not
 * reaped it yet is a zombie, which `kill(pid, 0)` still finds; on Linux, where
 * an orphan can wait on a subreaper that never reaps (as on CI), its state in
 * /proc says so.
 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const state = stat.slice(
      stat.lastIndexOf(')') + 2,
      stat.lastIndexOf(')') + 3,
    )
    return state !== 'Z' && state !== 'X'
  } catch {
    return true
  }
}

/**
 * Whether a killed process is gone within `ms`. A process closes its files
 * while it exits, before it is a zombie, so the call can settle on the closed
 * output a moment before the process is gone.
 */
async function gone(pid: number, ms = 2_000): Promise<boolean> {
  const until = Date.now() + ms
  while (alive(pid)) {
    if (Date.now() >= until) return false
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return true
}

/** Runs `script` under `sh`; resolves with the call and the PID of the background `sleep` it starts. */
async function started(
  exec: ReturnType<typeof groupExec>,
  script: string,
  signal: AbortSignal,
): Promise<{
  done: Promise<{ code: number; output: string }>
  sleeper: number
}> {
  let found: (pid: number) => void = () => undefined
  const sleeper = new Promise<number>((resolve) => {
    found = resolve
  })
  const done = exec('/bin/sh', ['-c', script], {
    cwd: root(),
    signal,
    onLine: (line) => {
      const match = /^sleeper (\d+)$/.exec(line)
      if (match != null) found(Number(match[1]))
    },
  })
  return { done, sleeper: await sleeper }
}

describe('Apple tool exec', () => {
  it('U14.15 an abort stops the tool and what it started, and the call settles once they are gone', async () => {
    const controller = new AbortController()
    const { done, sleeper } = await started(
      groupExec(5_000),
      'sleep 30 & echo "sleeper $!"; wait',
      controller.signal,
    )
    assert.equal(alive(sleeper), true)
    const at = Date.now()
    controller.abort(new Error('The stage has ended'))
    const result = await done
    assert.notEqual(result.code, 0)
    assert.ok(Date.now() - at < 4_000, 'SIGTERM was enough')
    assert.equal(await gone(sleeper), true)
  })

  it('U14.16 a tool that ignores SIGTERM is killed after the grace period; an aborted signal starts nothing', async () => {
    const controller = new AbortController()
    const { done, sleeper } = await started(
      groupExec(300),
      'trap "" TERM; sleep 30 & echo "sleeper $!"; wait',
      controller.signal,
    )
    const at = Date.now()
    controller.abort()
    await done
    assert.ok(Date.now() - at >= 250, 'waited for the grace period')
    assert.equal(await gone(sleeper), true)
    await assert.rejects(
      groupExec()('/bin/sh', ['-c', 'exit 0'], {
        cwd: root(),
        signal: controller.signal,
      }),
      /aborted/,
    )
    const reason = new AbortController()
    reason.abort(new Error('Cancelled by the master'))
    await assert.rejects(
      groupExec()('/bin/sh', ['-c', 'exit 0'], {
        cwd: root(),
        signal: reason.signal,
      }),
      /Cancelled by the master/,
    )
    // Without an abort the tool runs to its end in its own group.
    const ran = await groupExec()('/bin/sh', ['-c', 'echo fine'], {
      cwd: root(),
      signal: new AbortController().signal,
    })
    assert.deepEqual(ran, { code: 0, output: 'fine\n' })
  })
})
