import { execFileSync, spawn } from 'node:child_process'
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { uptime } from 'node:os'
import path from 'node:path'

/** How long a stopped git's helpers have to exit before they are killed. */
const STOP_GRACE_MS = 5_000

export interface StoppableGitOptions {
  cwd?: string | undefined
  env: NodeJS.ProcessEnv
  timeout: number
  signal?: AbortSignal | undefined
  /** A directory with a file named for git's process group while it runs, for `endLeftGits`. */
  records?: string | undefined
}

/** The process groups this process runs. */
const running = new Set<number>()

function signalGroup(group: number, how: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-group, how)
    return true
  } catch {
    // The group has exited.
    return false
  }
}

/** The process groups with a git in them; none where `ps` does not say. */
function gitGroups(): number[] {
  let rows: string
  try {
    rows = execFileSync('ps', ['-axo', 'pgid=,comm='], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return []
  }
  return rows.split('\n').flatMap((line) => {
    const [, id, comm] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? []
    // Not `gitea` or `gitlab-runner`.
    return /^git(-|$)/.test(path.basename(comm ?? '')) ? [Number(id)] : []
  })
}

/**
 * Stops the gits that a dead worker left running, by its `records`. On Linux
 * systemd ends them with the worker; launchd ends only the worker's own
 * process group. Settles once they are gone.
 */
export async function endLeftGits(records: string): Promise<void> {
  let names: string[]
  try {
    names = readdirSync(records)
  } catch {
    return
  }
  // A record of before this boot names a process that is gone.
  const booted = Date.now() - uptime() * 1000
  const left = names
    .filter((name) => {
      const file = lstatSync(path.join(records, name), {
        throwIfNoEntry: false,
      })
      return file != null && file.mtimeMs > booted
    })
    .map(Number)
    .filter((group) => group > 1)
  // A number may be another program's by now.
  const gits = left.length === 0 ? [] : gitGroups()
  await Promise.all(
    left
      .filter((group) => !running.has(group) && gits.includes(group))
      .map(async (group) => {
        signalGroup(group, 'SIGTERM')
        const began = Date.now()
        // One that not even SIGKILL ends, stuck on a disk, holds nobody up.
        while (
          signalGroup(group, 0) &&
          Date.now() - began < 2 * STOP_GRACE_MS
        ) {
          if (Date.now() - began > STOP_GRACE_MS) signalGroup(group, 'SIGKILL')
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
      }),
  )
  for (const name of names) rmSync(path.join(records, name), { force: true })
}

/** What git answered when it ended by itself and refused. */
export class GitRefused extends Error {
  constructor(
    args: string[],
    readonly code: number,
    readonly stderr: string,
    readonly stdout = '',
  ) {
    super(`Command failed: git ${args.join(' ')}\n${stderr.trim()}`)
  }
}

/**
 * Runs git as `execFile` does, but in a process group of its own. An abort,
 * or the timeout, stops git and every helper it started (`index-pack`, a
 * remote helper, a repack), and the promise settles only once they have all
 * exited, never while one may still write to the repository, but for one that
 * not even SIGKILL ends within seconds. It rejects with
 * `GitRefused` only when git ended by itself.
 */
export async function stoppableGit(
  args: string[],
  { cwd, env, timeout, signal, records }: StoppableGitOptions,
): Promise<{ stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const name = args.find((arg) => /^[a-z]/.test(arg)) ?? ''
    if (signal?.aborted === true) {
      reject(new Error(`git ${name} was stopped`))
      return
    }
    const child = spawn('git', args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.on('error', (error) => {
      // Only a git that never started has no close to wait for.
      if (child.pid == null) finish(error)
    })
    let record: string | undefined
    if (child.pid != null) {
      running.add(child.pid)
      if (records != null)
        try {
          mkdirSync(records, { recursive: true, mode: 0o700 })
          const file = path.join(records, String(child.pid))
          writeFileSync(file, '')
          record = file
        } catch {
          // A full disk: git itself says so.
        }
    }
    let stdout = ''
    let stderr = ''
    // Without a file descriptor left there are no pipes, only the error.
    const { stdout: out, stderr: err } = child as Partial<typeof child>
    out?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })
    err?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    let stopped: Error | undefined
    let force: NodeJS.Timeout | undefined
    const kill = (how: NodeJS.Signals): void => {
      if (child.pid != null) signalGroup(child.pid, how)
    }
    const stop = (reason: Error): void => {
      if (stopped != null) return
      stopped = reason
      kill('SIGTERM')
      // A helper that ignores the terminate signal is killed.
      force = setTimeout(() => kill('SIGKILL'), STOP_GRACE_MS).unref()
      if (child.pid != null) whenGone(reason, Date.now())
    }
    const aborted = (): void => stop(new Error(`git ${name} was stopped`))
    const timer = setTimeout(
      () => stop(new Error(`git ${name} timed out`)),
      timeout,
    ).unref()
    const finish = (error?: Error): void => {
      clearTimeout(timer)
      clearTimeout(force)
      signal?.removeEventListener('abort', aborted)
      if (child.pid != null) running.delete(child.pid)
      if (record != null) rmSync(record, { force: true })
      if (error != null) reject(error)
      else resolve({ stdout, stderr })
    }
    /**
     * Settles once no process of git's group is left. What git started
     * outside its group may hold the pipes for ever, so they do not count.
     */
    const whenGone = (reason: Error, began: number): void => {
      const there = signalGroup(child.pid!, 0)
      if (there && Date.now() - began < 2 * STOP_GRACE_MS) {
        setTimeout(() => whenGone(reason, began), 50)
        return
      }
      // One that nothing ends stays named, for the worker's next start.
      if (there) record = undefined
      out?.destroy()
      err?.destroy()
      finish(reason)
    }
    child.on('close', (code, killedBy) => {
      if (stopped != null) return
      if (code == null)
        finish(new Error(`git ${name} was killed (${killedBy ?? 'unknown'})`))
      else if (code !== 0) finish(new GitRefused(args, code, stderr, stdout))
      else finish()
    })
    signal?.addEventListener('abort', aborted, { once: true })
  })
}
