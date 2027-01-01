// The Test devices page's live feed: the engine's server-sent events
// (`GET /api/v2/test-devices/events`), read through the app's client. Each
// device or lease event re-reads the table; while the stream is down the
// table is re-read every 5 s, and the stream is tried again as often. While
// the page is hidden nothing is read and no stream is opened.
import { useEffect, useRef, useState } from 'react'
import { TEST_DEVICES_API } from '../../../shared/api/testDevices.js'
import { useApi } from '../../api/context.js'
import type { ApiClient } from '../../api/client.js'

/**
 * How often the table is read while the events stream is down, and the
 * stream retried (`pollMs`); how long a burst of events waits before one
 * re-read (`settleMs`). A test shortens them.
 */
export const feedTiming = { pollMs: 5_000, settleMs: 200 }

/** One server-sent event: its type, and its data as JSON when it is. */
export interface FeedEvent {
  type: string
  data: unknown
}

/** Splits server-sent events out of a text stream; `push` returns the events each chunk completes. */
export function sseParser(): (chunk: string) => FeedEvent[] {
  let buffer = ''
  return (chunk) => {
    buffer += chunk.replace(/\r\n?/g, '\n')
    const events: FeedEvent[] = []
    let end: number
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      let type = 'message'
      const data: string[] = []
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) continue
        const colon = line.indexOf(':')
        const field = colon < 0 ? line : line.slice(0, colon)
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
        if (field === 'event') type = value
        else if (field === 'data') data.push(value)
      }
      if (data.length === 0) continue
      let parsed: unknown = data.join('\n')
      try {
        parsed = JSON.parse(parsed as string)
      } catch {
        // Not JSON: kept as text.
      }
      events.push({ type, data: parsed })
    }
    return events
  }
}

/**
 * Reads the events stream until it ends, fails or `signal` fires, handing
 * each event to `onEvent`; `onOpen` once the engine answered.
 */
export async function readEvents(
  client: ApiClient,
  signal: AbortSignal,
  onOpen: () => void,
  onEvent: (event: FeedEvent) => void,
): Promise<void> {
  const response = await client.stream(`${TEST_DEVICES_API}/events`, {
    headers: { Accept: 'text/event-stream' },
    signal,
  })
  onOpen()
  const body = response.body
  if (body == null) return
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const parse = sseParser()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      for (const event of parse(decoder.decode(value, { stream: true })))
        onEvent(event)
    }
  } finally {
    reader.releaseLock()
  }
}

/** Whether an event changes what the table shows: a device's or a lease's. */
export const changesTable = (event: FeedEvent): boolean =>
  event.type.startsWith('device.') || event.type.startsWith('lease.')

export type FeedState = 'connecting' | 'live' | 'polling'

/**
 * Follows the engine's events: `refresh` after each device or lease event
 * (bursts settled into one), and every `feedTiming.pollMs` while the stream is
 * down. `onEvent` sees every event. While the page is hidden an open stream
 * stays, but its events go unheard and a lost one is not tried again: the
 * caller reads once when the page shows. Returns the stream's state.
 */
export function useDeviceFeed(
  refresh: () => void,
  onEvent?: (event: FeedEvent) => void,
): FeedState {
  const client = useApi()
  const [state, setState] = useState<FeedState>('connecting')
  const latest = useRef({ refresh, onEvent })
  latest.current = { refresh, onEvent }
  useEffect(() => {
    const stop = new AbortController()
    let settle: ReturnType<typeof setTimeout> | undefined
    let poll: ReturnType<typeof setInterval> | undefined
    let down = false
    let waiting = false
    const soon = (): void => {
      clearTimeout(settle)
      settle = setTimeout(() => {
        if (!document.hidden) latest.current.refresh()
      }, feedTiming.settleMs)
    }
    const arm = (): void => {
      clearInterval(poll)
      if (down && !document.hidden)
        poll = setInterval(() => latest.current.refresh(), feedTiming.pollMs)
    }
    const polling = (): void => {
      if (stop.signal.aborted || down) return
      setState('polling')
      down = true
      arm()
    }
    const connect = (): void => {
      if (stop.signal.aborted) return
      waiting = document.hidden
      if (waiting) return
      readEvents(
        client,
        stop.signal,
        () => {
          down = false
          arm()
          setState('live')
          // What changed while it was down.
          soon()
        },
        (event) => {
          if (document.hidden) return
          latest.current.onEvent?.(event)
          if (changesTable(event)) soon()
        },
      ).then(
        () => {
          polling()
          setTimeout(connect, feedTiming.pollMs)
        },
        () => {
          polling()
          if (!stop.signal.aborted) setTimeout(connect, feedTiming.pollMs)
        },
      )
    }
    const visibility = (): void => {
      arm()
      if (waiting) connect()
    }
    document.addEventListener('visibilitychange', visibility)
    connect()
    return (): void => {
      document.removeEventListener('visibilitychange', visibility)
      stop.abort()
      clearTimeout(settle)
      clearInterval(poll)
    }
  }, [client])
  return state
}
