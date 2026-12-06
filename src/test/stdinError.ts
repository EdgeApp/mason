import { existsSync, readFileSync } from 'node:fs'
import { Socket } from 'node:net'
import path from 'node:path'

/**
 * A shell script for `stdinFailure`: it writes `ready` once its SIGTERM trap
 * is set, and on SIGTERM writes `stopped`, ends its `sleep` and exits 0.
 */
export function stoppableScript(dir: string): string {
  const ready = JSON.stringify(path.join(dir, 'ready'))
  const stopped = JSON.stringify(path.join(dir, 'stopped'))
  return `trap 'echo stopped > ${stopped}; kill $! 2>/dev/null; exit 0' TERM; sleep 30 & echo > ${ready}; wait`
}

/** Whether the `stoppableScript` in `dir` ran its SIGTERM trap. */
export function stopped(dir: string): boolean {
  const file = path.join(dir, 'stopped')
  return existsSync(file) && readFileSync(file, 'utf8') === 'stopped\n'
}

/**
 * Makes the next child `stdin` that ends with `input` fail with `error`
 * instead, once the `stoppableScript` in `dir` is ready. Returns the undo.
 */
export function stdinFailure(
  dir: string,
  input: string,
  error: Error,
): () => void {
  const end = Socket.prototype.end
  const ready = path.join(dir, 'ready')
  Socket.prototype.end = function (this: Socket, ...args: unknown[]) {
    if (args[0] !== input)
      return (end as (...a: unknown[]) => Socket).apply(this, args)
    const poll = setInterval(() => {
      if (!existsSync(ready)) return
      clearInterval(poll)
      this.emit('error', error)
    }, 10)
    return this
  } as typeof end
  return () => {
    Socket.prototype.end = end
  }
}
