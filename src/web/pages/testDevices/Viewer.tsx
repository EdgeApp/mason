// The viewer: a leased device's live screen in a dialog, ported from the
// engine's own viewer (engine/pkg/daemon/viewer.html). It reads `GET
// /api/v2/test-devices/devices/<id>/stream` (fragmented MP4) with the
// holder's `X-Maestro-Lease`, and plays it through Media Source Extensions:
// the `<video>` plays `URL.createObjectURL(mediaSource)`, a `blob:` URL,
// which the shell's Content-Security-Policy allows (`media-src blob:`).
// Closing the dialog cancels the stream.
import { asUnknown } from 'cleaners'
import { useEffect, useRef, useState, type JSX } from 'react'
import {
  TEST_DEVICES_API,
  type EngineDevice,
} from '../../../shared/api/testDevices.js'
import { useApi } from '../../api/context.js'
import { pageShown } from '../../hooks/usePolled.js'
import { Button } from '../../ui/Button.js'
import { Sheet } from '../../ui/Sheet.js'

/** The frame rate the viewer asks for. */
export const VIEWER_FPS = 15
/** How long after a stream ends the viewer asks again. */
export const RECONNECT_MS = 2_000

/** Behind the live edge by more than this, play faster. */
const CATCH_UP_S = 1
/** Within this of the edge, play at normal speed again. */
const CAUGHT_UP_S = 0.6
const CATCH_UP_RATE = 1.5
/** Behind by more than this, seek. */
const JUMP_S = 3

/**
 * How playback keeps up with the newest buffered range `[start, end)` at
 * time `t` and `rate`: `seek` to jump, `rate` for the playback rate. A short
 * lag is played away faster; only a long one (a reconnect, a still screen's
 * single long frame) seeks, since a seek restarts decoding at a keyframe.
 */
export function liveStep(
  start: number,
  end: number,
  t: number,
  rate: number,
): { seek?: number; rate: number } {
  if (t < start) return { seek: start, rate: 1 }
  const behind = end - t
  if (behind > JUMP_S)
    return { seek: Math.max(start, end - CAUGHT_UP_S), rate: 1 }
  if (behind > CATCH_UP_S) return { rate: CATCH_UP_RATE }
  if (behind < CAUGHT_UP_S) return { rate: 1 }
  return { rate }
}

const u32 = (b: Uint8Array, o: number): number =>
  ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0
const boxType = (b: Uint8Array, o: number): string =>
  String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!)
const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array(a.length + b.length)
  out.set(a)
  out.set(b, a.length)
  return out
}

/** The first box of type `t` between `start` and `end`. */
function child(
  b: Uint8Array,
  start: number,
  end: number,
  t: string,
): { at: number; end: number } | null {
  for (let o = start; o + 8 <= end; ) {
    const n = u32(b, o)
    if (n < 8 || o + n > end) return null
    if (boxType(b, o + 4) === t) return { at: o, end: o + n }
    o += n
  }
  return null
}

/** A one-sample fragment's track, decode time and where its trun keeps the sample's duration. */
function sample(
  f: Uint8Array,
): { track: number; time: number; durAt: number } | null {
  const traf = child(f, 8, u32(f, 0), 'traf')
  if (traf == null) return null
  const tfhd = child(f, traf.at + 8, traf.end, 'tfhd')
  const tfdt = child(f, traf.at + 8, traf.end, 'tfdt')
  const trun = child(f, traf.at + 8, traf.end, 'trun')
  if (tfhd == null || tfdt == null || trun == null) return null
  const time =
    f[tfdt.at + 8] === 1
      ? u32(f, tfdt.at + 12) * 4294967296 + u32(f, tfdt.at + 16)
      : u32(f, tfdt.at + 12)
  const flags = u32(f, trun.at + 8) & 0xffffff
  if (u32(f, trun.at + 12) !== 1 || (flags & 0x100) === 0) return null
  const durAt =
    trun.at + 16 + ((flags & 0x1) !== 0 ? 4 : 0) + ((flags & 0x4) !== 0 ? 4 : 0)
  return { track: u32(f, tfhd.at + 12), time, durAt }
}

/**
 * Re-cuts a stream's bytes into whole boxes for `emit`, holding each
 * track's newest fragment back until its next one arrives and writing the
 * real gap as the held sample's duration. The engine can only estimate a
 * sample's duration, and Media Source Extensions treat a gap over twice the
 * previous duration as a discontinuity, which froze an Android device's
 * picture until its next keyframe. A fragment it cannot read passes through
 * unchanged; `flush` passes on what is held when the stream ends.
 */
export function makeRetimer(emit: (box: Uint8Array) => void): {
  push: (chunk: Uint8Array) => void
  flush: () => void
} {
  let buf: Uint8Array = new Uint8Array(0)
  let moof: Uint8Array | null = null
  const held = new Map<
    number,
    { bytes: Uint8Array; time: number; durAt: number }
  >()
  const fragment = (f: Uint8Array): void => {
    const s = sample(f)
    if (s == null) {
      emit(f)
      return
    }
    const prev = held.get(s.track)
    if (prev != null) {
      const gap = s.time - prev.time
      if (gap > 0 && gap < 4294967296) {
        const at = prev.durAt
        prev.bytes[at] = gap >>> 24
        prev.bytes[at + 1] = (gap >>> 16) & 0xff
        prev.bytes[at + 2] = (gap >>> 8) & 0xff
        prev.bytes[at + 3] = gap & 0xff
      }
      emit(prev.bytes)
    }
    held.set(s.track, { bytes: f, time: s.time, durAt: s.durAt })
  }
  return {
    push(chunk): void {
      buf = buf.length > 0 ? concat(buf, chunk) : chunk
      let o = 0
      while (buf.length - o >= 8) {
        const n = u32(buf, o)
        if (n < 8) throw new Error('bad box in the stream')
        if (buf.length - o < n) break
        const box = buf.slice(o, o + n)
        o += n
        const t = boxType(box, 4)
        if (t === 'moof') moof = box
        else if (t === 'mdat' && moof != null) {
          fragment(concat(moof, box))
          moof = null
        } else emit(box)
      }
      buf = buf.slice(o)
    },
    flush(): void {
      for (const h of held.values()) emit(h.bytes)
      held.clear()
    },
  }
}

/** What the viewer needs of the browser's media; a test supplies its own. */
export const media = {
  create: (): MediaSource => new MediaSource(),
  url: (source: MediaSource): string => URL.createObjectURL(source),
  revoke: (url: string): void => URL.revokeObjectURL(url),
  supported: (mime: string): boolean =>
    typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(mime),
}

/**
 * Plays one stream response into `video` until it ends, `signal` fires or
 * playback fails (a refused append, a decode error, a closed source).
 */
export async function play(
  video: HTMLVideoElement,
  response: Response,
  mime: string,
  signal: AbortSignal,
): Promise<void> {
  const source = media.create()
  const url = media.url(source)
  let failed = ''
  // Ends the read under way once the body is being read, so a failure is
  // reported at once and not at the next chunk (a still screen sends none).
  let cancel = (): void => undefined
  const fail = (why: string): void => {
    if (failed === '') failed = why
    cancel()
  }
  const onError = (): void =>
    fail(
      video.error == null
        ? `playback failed: the media source is ${source.readyState}`
        : `playback failed: ${video.error.message || `media error ${video.error.code}`}`,
    )
  let tick: ReturnType<typeof setInterval> | undefined
  try {
    video.src = url
    await new Promise((resolve) =>
      source.addEventListener('sourceopen', resolve, { once: true }),
    )
    video.addEventListener('error', onError)
    source.addEventListener('sourceclose', onError)
    const buffer = source.addSourceBuffer(mime)
    const queue: Uint8Array[] = []
    const pump = (): void => {
      if (buffer.updating || queue.length === 0 || source.readyState !== 'open')
        return
      const data = queue.reduce(concat)
      queue.length = 0
      try {
        buffer.appendBuffer(data as BufferSource)
      } catch (error) {
        if (
          (error as Error).name === 'QuotaExceededError' &&
          video.currentTime > 2
        ) {
          queue.unshift(data)
          buffer.remove(0, video.currentTime - 1)
        } else fail(`playback failed: ${(error as Error).message}`)
      }
    }
    const seekLive = (): void => {
      const b = buffer.buffered
      if (b.length === 0 || video.seeking) return
      const step = liveStep(
        b.start(b.length - 1),
        b.end(b.length - 1),
        video.currentTime,
        video.playbackRate,
      )
      if (step.rate !== video.playbackRate) video.playbackRate = step.rate
      if (step.seek !== undefined) video.currentTime = step.seek
    }
    tick = setInterval(seekLive, 250)
    buffer.addEventListener('updateend', () => {
      if (failed !== '') return
      if (buffer.buffered.length > 0) {
        seekLive()
        const start = buffer.buffered.start(0)
        if (!buffer.updating && video.currentTime - start > 30) {
          buffer.remove(start, video.currentTime - 10)
          return
        }
      }
      pump()
    })
    const retimer = makeRetimer((box) => queue.push(box))
    const reader = response.body!.getReader()
    // Closing ends the read under way, whatever the body does with the abort.
    cancel = (): void => void reader.cancel().catch(() => undefined)
    signal.addEventListener('abort', cancel, { once: true })
    void video.play?.()?.catch?.(() => undefined)
    try {
      for (;;) {
        if (failed !== '') throw new Error(failed)
        const { done, value } = await reader.read()
        if (done || signal.aborted) break
        retimer.push(value)
        pump()
      }
      retimer.flush()
      pump()
    } finally {
      signal.removeEventListener('abort', cancel)
      cancel()
    }
    if (failed !== '') throw new Error(failed)
  } finally {
    clearInterval(tick)
    video.removeEventListener('error', onError)
    source.removeEventListener('sourceclose', onError)
    media.revoke(url)
  }
}

/** The leased device's screen, live, until the dialog closes. */
export function Viewer({
  device,
  lease,
  onClose,
}: {
  device: EngineDevice
  /** The viewer's own lease, sent as `X-Maestro-Lease`. */
  lease: string
  onClose: () => void
}): JSX.Element {
  const client = useApi()
  const video = useRef<HTMLVideoElement>(null)
  const [state, setState] = useState<{ playing: boolean; error?: string }>({
    playing: false,
  })
  useEffect(() => {
    const stop = new AbortController()
    const headers = { 'X-Maestro-Lease': lease }
    const base = `${TEST_DEVICES_API}/devices/${encodeURIComponent(device.id)}`
    /** The stream; a leased device no session has attached yet is attached first. */
    const open = async (): Promise<Response> => {
      try {
        return await client.stream(
          `${base}/stream?fps=${VIEWER_FPS}&audio=false`,
          { headers, signal: stop.signal },
        )
      } catch (error) {
        if ((error as { code?: string }).code !== 'DEVICE_NOT_ATTACHED')
          throw error
        await client.post(`${base}/attach`, asUnknown, {
          body: {},
          headers,
          signal: stop.signal,
        })
        return await client.stream(
          `${base}/stream?fps=${VIEWER_FPS}&audio=false`,
          { headers, signal: stop.signal },
        )
      }
    }
    const run = async (): Promise<void> => {
      while (!stop.signal.aborted) {
        try {
          const response = await open()
          if (stop.signal.aborted) return
          const codecs = response.headers.get('X-Maestro-Codecs') ?? ''
          const mime = `video/mp4; codecs="${codecs}"`
          if (!media.supported(mime)) {
            void response.body?.cancel().catch(() => undefined)
            setState({
              playing: false,
              error: `This browser cannot play ${codecs || 'the stream'}`,
            })
            return
          }
          setState({ playing: true })
          if (video.current != null)
            await play(video.current, response, mime, stop.signal)
        } catch (error) {
          if (stop.signal.aborted) return
          setState({ playing: false, error: (error as Error).message })
          // A device without a screen stream never gets one: stop asking.
          if ((error as { code?: string }).code === 'CAPTURE_UNAVAILABLE')
            return
        }
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS))
        // A lost stream is not asked for again while nobody sees it.
        await pageShown(stop.signal)
      }
    }
    void run()
    return (): void => stop.abort()
  }, [client, device.id, lease])
  return (
    <Sheet
      open
      size="large"
      onClose={onClose}
      title={`${device.name ?? device.id}, live`}
      footer={
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="m-testdevices__viewer">
        <video
          ref={video}
          muted
          autoPlay
          playsInline
          aria-label={`${device.name ?? device.id}’s screen`}
        />
        {state.error != null && (
          <p role="alert" className="m-testdevices__viewer-error">
            {state.error}
          </p>
        )}
        {!state.playing && state.error == null && (
          <p className="m-secondary">Connecting to the screen…</p>
        )}
      </div>
    </Sheet>
  )
}
