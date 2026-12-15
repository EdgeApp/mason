import { spawn } from 'node:child_process'
import type { Exec } from './archive.js'

/** Signals a process group, ignoring one that is already gone. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

/**
 * An `Exec` that runs a tool for the Apple steps, streaming each output line
 * and keeping the output. With a `signal`, the tool runs in a process group
 * of its own: an abort sends the group SIGTERM, and SIGKILL after `graceMs`,
 * so `xcodebuild`'s build service and compilers stop with it. The call
 * settles only once the tool's output closes, when nothing it started still
 * holds it.
 */
export function groupExec(graceMs = 10_000): Exec {
  return async (file, args, options) =>
    await new Promise((resolve, reject) => {
      const { signal } = options
      if (signal?.aborted === true) {
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Error('The stage has ended'),
        )
        return
      }
      const child = spawn(file, args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: signal != null,
      })
      let output = ''
      let force: NodeJS.Timeout | undefined
      const stop = (): void => {
        if (child.pid == null) return
        signalGroup(child.pid, 'SIGTERM')
        const pid = child.pid
        force = setTimeout(() => signalGroup(pid, 'SIGKILL'), graceMs)
      }
      signal?.addEventListener('abort', stop, { once: true })
      // Each stream keeps its own unfinished line, so the two never mix within a line.
      const pending = { stdout: '', stderr: '' }
      const take =
        (stream: keyof typeof pending) =>
        (chunk: Buffer): void => {
          const text = chunk.toString()
          output += text
          const lines = (pending[stream] + text).split('\n')
          pending[stream] = lines.pop() ?? ''
          for (const line of lines) options.onLine?.(line)
        }
      child.stdout.on('data', take('stdout'))
      child.stderr.on('data', take('stderr'))
      child.once('error', (error) => {
        signal?.removeEventListener('abort', stop)
        reject(error)
      })
      child.once('close', (code) => {
        signal?.removeEventListener('abort', stop)
        clearTimeout(force)
        for (const rest of Object.values(pending))
          if (rest !== '') options.onLine?.(rest)
        resolve({ code: code ?? 1, output })
      })
    })
}

/** Runs a tool for the Apple steps; see `groupExec`. */
export const spawnExec: Exec = groupExec()
