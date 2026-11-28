import type { Writable } from 'node:stream'

/**
 * The `stdin` errors that mean the child closed its end: `EPIPE`, or
 * `ECONNRESET` on Linux, where a child's stdio is a Unix socket pair and a
 * child that exits with input unread resets a write already under way.
 */
const PEER_CLOSED = new Set(['EPIPE', 'ECONNRESET'])

/**
 * The `error` listener for a child's `stdin` wherever Mason writes a child's
 * input. A child that exits before reading its input makes the write fail
 * with `EPIPE` or `ECONNRESET`, which is ignored: the run's outcome is the
 * child's exit. Any other `stdin` error is handed to `onError`. Without a
 * listener, the error is an uncaught exception that ends the whole process.
 */
export function stdinErrorListener(
  onError: (error: Error) => void,
): (error: NodeJS.ErrnoException) => void {
  return (error) => {
    if (!PEER_CLOSED.has(error.code ?? '')) onError(error)
  }
}

/**
 * Puts `stdinErrorListener` on a child's `stdin`. The first `stdin` error
 * other than `EPIPE` or `ECONNRESET` is kept and `kill` stops the child,
 * which still owns whatever it was working on. The returned function gives
 * the kept error: the caller settles on it once the child has closed, so it
 * never reports a failure while the program is still running.
 */
export function watchStdin(
  stdin: Writable | null | undefined,
  kill: () => void,
): () => Error | undefined {
  let failure: Error | undefined
  stdin?.on(
    'error',
    stdinErrorListener((error) => {
      if (failure != null) return
      failure = error
      kill()
    }),
  )
  return () => failure
}
