/**
 * Waits `ms`, waking early (and quietly) when `signal` aborts; at once
 * when it already has. `sleep` is the caller's injected wait (the tests'
 * clock); without it a timer waits, cleared when the wait ends. The abort
 * listener is removed either way.
 */
export async function pause(
  ms: number,
  options: { signal?: AbortSignal; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const { signal, sleep } = options
  if (signal?.aborted === true) return
  let aborted!: () => void
  const abort = new Promise<void>((resolve) => (aborted = resolve))
  signal?.addEventListener('abort', aborted, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      sleep?.(ms) ??
        new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))),
      abort,
    ])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', aborted)
  }
}
