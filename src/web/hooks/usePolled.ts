// A read kept current by asking again: `useResource`, read once more a set
// time after each answer lands, for what changes with no /live event to say
// so.
import { useEffect, useRef, useState } from 'react'
import type { Cleaner } from 'cleaners'
import type { ApiError } from '../api/client.js'
import type { Topic } from '../live/LiveProvider.js'
import { useResource, type Resource } from './useResource.js'

/** The longest wait between two reads of a polled view that keeps failing. */
export const MAX_POLL_BACKOFF_MS = 30_000

/**
 * Whether a failed read is one asking again cannot change: a 4xx, such as
 * what it reads removed (404) or the viewer's role taken away (403).
 */
export const lastingFailure = (error: ApiError | undefined): boolean =>
  error != null && error.status >= 400 && error.status < 500

/**
 * The wait before the next read of a polled view after `failures` reads in
 * a row failed: `base`, doubled per failure up to MAX_POLL_BACKOFF_MS.
 */
export const pollDelay = (base: number, failures: number): number =>
  Math.min(base * 2 ** failures, MAX_POLL_BACKOFF_MS)

/** Whether the page is hidden (another tab, a minimized window), as it changes. */
export function usePageHidden(): boolean {
  const [hidden, setHidden] = useState(() => document.hidden)
  useEffect(() => {
    const changed = (): void => setHidden(document.hidden)
    document.addEventListener('visibilitychange', changed)
    // It may have changed between the first drawing and now.
    changed()
    return (): void => document.removeEventListener('visibilitychange', changed)
  }, [])
  return hidden
}

/** Waits until the page shows, or `signal` fires; not at all when it shows now. */
export async function pageShown(signal: AbortSignal): Promise<void> {
  if (!document.hidden || signal.aborted) return
  await new Promise<void>((resolve) => {
    const check = (): void => {
      if (document.hidden && !signal.aborted) return
      document.removeEventListener('visibilitychange', check)
      signal.removeEventListener('abort', check)
      resolve()
    }
    document.addEventListener('visibilitychange', check)
    signal.addEventListener('abort', check)
  })
}

/** Runs `read` once each time the page shows again, given whether it is `hidden`. */
export function useShownAgain(hidden: boolean, read: () => void): void {
  const wasHidden = useRef(hidden)
  useEffect(() => {
    if (wasHidden.current && !hidden) read()
    wasHidden.current = hidden
  }, [hidden, read])
}

export interface PolledOptions<T> {
  /** How long after an answer lands the next read starts. */
  everyMs: number
  /** Whether the latest answer is worth reading again; always, when absent. */
  active?: (data: T | undefined) => boolean
  /** The topics whose invalidation also reads it again, while the page shows. */
  invalidatedBy?: Topic[]
}

/**
 * Reads `path` and, while the page shows and `active` says so, reads it
 * again `everyMs` after each answer. The next read is armed only once the
 * last has landed, so a slow link never has its answers aborted by the next
 * tick; a 4xx stops it, and any other failure backs off, doubling up to
 * 30 s. Nothing is read while the page is hidden, and it is read once when
 * the page shows again.
 */
export function usePolled<T>(
  path: string,
  cleaner: Cleaner<T>,
  { everyMs, active, invalidatedBy = [] }: PolledOptions<T>,
): Resource<T> {
  const hidden = usePageHidden()
  const read = useResource(path, cleaner, {
    invalidatedBy: hidden ? [] : invalidatedBy,
  })
  const { reload, loading, error } = read
  useShownAgain(hidden, reload)
  const [failures, setFailures] = useState(0)
  useEffect(() => {
    if (loading) return
    setFailures((n) => (error == null ? 0 : n + 1))
  }, [loading, error])
  const wanted =
    !hidden &&
    !loading &&
    !lastingFailure(error) &&
    (active?.(read.data) ?? true)
  // Each read arms the next, whatever is drawn between: on a busy page an
  // answer can land before its read's loading state is drawn, and `wanted`
  // then never changes. A read still under way clears the timer again.
  const [reads, setReads] = useState(0)
  useEffect(() => {
    if (!wanted) return undefined
    const timer = setTimeout(
      () => {
        reload()
        setReads((n) => n + 1)
      },
      pollDelay(everyMs, failures),
    )
    return (): void => clearTimeout(timer)
  }, [wanted, everyMs, failures, reads, reload])
  return read
}
