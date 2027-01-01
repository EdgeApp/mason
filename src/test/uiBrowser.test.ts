// What the browser suites share: Chrome trusting the test nodes'
// certificates, a page in it, the checks that wait for a page, the frame
// samplers and the recordings. It holds no case; only those suites run it, so
// it is named as a test for the coverage gate to leave it out, as
// src/upload/fixtures.test.ts is. Its environment is uiAcceptance.test.ts's.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import {
  copyFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import type { RunningNode } from '../node/serve.js'
import type { MasonDaemon } from './masonBrowser.js'

const {
  MASON_TEST_ROOT: parent,
  MASON_ARTIFACTS: artifacts,
  MASON_BROWSER_BIN: browserBin,
} = process.env

// Frames are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any
const quote = (value: string): string =>
  "'" + value.replaceAll("'", "'\\''") + "'"
/** A certificate's public key pin, as Chrome's SPKI list takes it. */
const spki = (cert: Buffer): string =>
  createHash('sha256')
    .update(
      new X509Certificate(cert).publicKey.export({
        type: 'spki',
        format: 'der',
      }),
    )
    .digest('base64')

/** A node's own address, on this computer. */
export const origin = (node: RunningNode): string =>
  node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')

/**
 * Writes the browser wrapper: Chrome trusting each given node's certificate,
 * and the identity fixture's when a suite has one. Each attach starts a fresh
 * Chrome from it, so it applies from the next one.
 */
export const trust = (
  wrapper: string,
  nodes: RunningNode[],
  identity?: { certificate: Buffer },
): void => {
  const pins = [
    ...nodes.map((node) =>
      node.web!.certificate!.pin.replace(/^sha256\/\//, ''),
    ),
    ...(identity == null ? [] : [spki(identity.certificate)]),
  ].join(',')
  const pinned = `--ignore-certificate-errors-spki-list=${quote(pins)}`
  // The driver starts Chrome with its background networking off, which
  // leaves `subscribe()` waiting for good: it goes through that connection.
  const online =
    'for a do shift; [ "$a" = --disable-background-networking ] || set -- "$@" "$a"; done\n'
  const write = (suffix: string, flags: string, first = ''): void =>
    writeFileSync(
      wrapper + suffix,
      `#!/bin/sh\n${first}exec ${quote(browserBin!)} --host-resolver-rules=${quote('MAP identity.example.test 127.0.0.1')} ${flags} "$@"\n`,
      { mode: 0o700 },
    )
  const twice = '--force-device-scale-factor=2'
  write('', pinned)
  write('@2x', `${pinned} ${twice}`)
  write('+push', pinned, online)
  write('+push@2x', `${pinned} ${twice}`, online)
  write('+untrusted', '')
}

/**
 * A fresh Chrome (its own profile) at a window size, on a node's origin;
 * at a pixel ratio of 2 with `scale: 2`, for screenshots framed like
 * before shots taken at that ratio. `push` can subscribe to pushes;
 * `untrusted` trusts none of the nodes' certificates.
 */
export const browser = async (
  { daemon, wrapper }: { daemon: MasonDaemon; wrapper: string },
  name: string,
  node: RunningNode,
  windowSize: string,
  { scale = 1, kind }: { scale?: 1 | 2; kind?: 'push' | 'untrusted' } = {},
): Promise<{
  open: (suffix: string) => Promise<void>
  visible: (text: string) => Promise<void>
  gone: (text: string) => Promise<void>
  tap: (css: string) => Promise<void>
  type: (css: string, text: string) => Promise<void>
  script: (script: string) => Promise<unknown>
  command: (name: string, value?: unknown) => Promise<unknown>
  shot: (file: string) => Promise<void>
  close: () => Promise<void>
}> => {
  const base = origin(node)
  const device = await daemon.attach({
    device: name,
    platform: 'web',
    url: base,
    extra: {
      browser: `${wrapper}${kind == null ? '' : `+${kind}`}${scale === 2 ? '@2x' : ''}`,
      windowSize,
    },
    artifacts: 'none',
    commandTimeout: 30000,
    // Mason writes reports here; the artifacts directory holds only proof.
    outputDir: path.join(realpathSync(parent!), 'mason-output'),
  })
  const retry = async (step: () => Promise<unknown>): Promise<void> => {
    try {
      await step()
    } catch (error) {
      // A navigation can land mid-command; the page is asked once more.
      if (!/navigated|execution context|find context/i.test(String(error)))
        throw error
      await step()
    }
  }
  return {
    open: async (suffix): Promise<void> => {
      await device.command('openBrowser', { url: base + suffix })
    },
    visible: async (text): Promise<void> =>
      await retry(
        async () =>
          await device.command('assertVisible', { text, timeout: 30000 }),
      ),
    gone: async (text): Promise<void> =>
      await retry(
        async () =>
          await device.command('assertNotVisible', { text, timeout: 30000 }),
      ),
    tap: async (css): Promise<void> =>
      await retry(async () => await device.command('tapOn', { css })),
    type: async (css, text): Promise<void> => {
      await device.command('tapOn', { css })
      await device.command('inputText', { text })
    },
    script: async (script): Promise<unknown> =>
      await device.command('evalBrowserScript', { script }),
    command: async (command, value): Promise<unknown> =>
      await device.command(command, value),
    shot: async (file): Promise<void> => {
      // Let fonts and layout settle before the capture.
      await new Promise((resolve) => setTimeout(resolve, 500))
      writeFileSync(path.join(artifacts!, file), await device.screenshot())
    },
    close: async (): Promise<void> => {
      // Detach only: the daemon is shared by every scenario here.
      await daemon.detach(name).catch(() => undefined)
    },
  }
}
export type Browser = Awaited<ReturnType<typeof browser>>

/** Runs a check in the page until it stops throwing, for up to 20 seconds. */
export const settled = async (b: Browser, check: string): Promise<void> => {
  const deadline = Date.now() + 20_000
  for (;;) {
    try {
      await b.script(check)
      return
    } catch (error) {
      if (Date.now() > deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
}

/** The master's sign-in form, by username or email. */
export const masterSignIn = async (
  b: Browser,
  identifier: string,
  password: string,
): Promise<void> => {
  await b.open('/sign-in')
  await b.visible('^Sign in$')
  await b.type('#sign-in-username', identifier)
  await b.type('#sign-in-password', password)
  await b.tap('form[name="sign-in"] button[type="submit"]')
}

/** A value the page computes, read back through the driver as text. */
export const value = async (b: Browser, expression: string): Promise<string> =>
  String(
    ((await b.script(`return String(${expression})`)) as { data?: unknown })
      ?.data ?? '',
  )

/** Sets a React-controlled field's value as typing would (a select's too). */
export const fill = async (
  b: Browser,
  css: string,
  text: string,
): Promise<void> => {
  await b.script(
    `const e = document.querySelector(${JSON.stringify(css)}); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(text)}); e.dispatchEvent(new Event(e.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))`,
  )
}

/** Presses the button whose words are `text` (its icon's glyph aside), inside `scope` (the page by default). */
export const press = async (
  b: Browser,
  text: string,
  scope = 'document',
): Promise<void> => {
  await b.script(
    `const button = [...${scope === 'document' ? 'document' : `document.querySelector(${JSON.stringify(scope)})`}.querySelectorAll('button, [role=menuitem]')].find((e) => e.textContent.replace(/[\\uE000-\\uF8FF]/g, '').trim() === ${JSON.stringify(text)} && !e.disabled); if (button == null) throw new Error('No button ' + ${JSON.stringify(text)}); button.click()`,
  )
}

/** Waits until the page's expression is true, or fails saying what did not happen. */
export const holds = async (
  b: Browser,
  expression: string,
  what: string,
): Promise<void> => {
  const deadline = Date.now() + 30_000
  for (;;) {
    const done = await value(b, `Boolean(${expression})`).catch(() => '')
    if (done === 'true') return
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

/**
 * Starts sampling `read` (a function body returning an object) on every
 * frame for `ms`, its first frame taken before `act` (a page script) runs;
 * each frame carries `t`, its milliseconds from the start.
 */
export const startFrames = async (
  b: Browser,
  read: string,
  ms: number,
  act = '',
): Promise<void> => {
  await b.script(`
    const t0 = performance.now()
    const state = { list: [], done: false }
    window.masonSample = state
    const read = () => {
      let frame
      try { frame = (() => { ${read} })() } catch (error) { frame = { error: String(error) } }
      frame.t = Math.round(performance.now() - t0)
      state.list.push(frame)
      if (performance.now() - t0 < ${ms}) requestAnimationFrame(read)
      else state.done = true
    }
    read();
    ${act}
  `)
}

/** The frames `startFrames` sampled, once it is done. */
export const collectFrames = async (b: Browser): Promise<Json[]> => {
  await holds(b, 'window.masonSample?.done === true', 'the sampled frames')
  return JSON.parse(
    await value(b, 'JSON.stringify(window.masonSample.list)'),
  ) as Json[]
}

export const sampleFrames = async (
  b: Browser,
  read: string,
  ms: number,
  act = '',
): Promise<Json[]> => {
  await startFrames(b, read, ms, act)
  return await collectFrames(b)
}

/** The frames as a tab-separated table, under a heading. */
export const frameTable = (title: string, frames: Json[]): string => {
  const keys = [
    ...new Set(frames.flatMap((frame) => Object.keys(frame))),
  ].filter((key) => key !== 't')
  return [
    `# ${title}, ${frames.length} frames`,
    ['t_ms', ...keys].join('\t'),
    ...frames.map((frame) =>
      [frame.t, ...keys.map((key) => JSON.stringify(frame[key]))].join('\t'),
    ),
    '',
  ].join('\n')
}

/** A value that moves from its first to its last over several frames, never in one step. */
export const movesSmoothly = (values: number[], what: string): void => {
  const from = values[0]!
  const to = values.at(-1)!
  const low = Math.min(from, to)
  const high = Math.max(from, to)
  assert(high - low > 0, `${what} moves: ${from} → ${to}`)
  const near = (high - low) * 0.02
  const between = values.filter((v) => v > low + near && v < high - near)
  assert(
    between.length >= 1,
    `${what}: ${between.length} frames between (${values.join(' ')})`,
  )
  const steps = values.slice(1).map((v, n) => Math.abs(v - values[n]!))
  assert(
    // A loaded machine draws ~10 frames a second, so a 250 ms move may
    // show only one or two frames in between.
    Math.max(...steps) < (high - low) * 0.95,
    `${what} moves in one step: ${values.join(' ')}`,
  )
}

/**
 * Samples every painted frame for `ms`: each named expression, a number
 * (a height or a top in px), into `window.masonN14`, whose `stop` ends it
 * sooner.
 */
export const n14SampleScript = (
  reads: Record<string, string>,
  ms: number,
  next = 'requestAnimationFrame(() => setTimeout(read, 0))',
): string => `
  const t0 = performance.now()
  const state = { list: [], done: false }
  window.masonN14 = state
  const read = () => {
    const frame = { t: Math.round(performance.now() - t0) }
    ${Object.entries(reads)
      .map(
        ([name, expression]) =>
          `try { frame[${JSON.stringify(name)}] = Math.round((${expression}) * 10) / 10 } catch { frame[${JSON.stringify(name)}] = -1 }`,
      )
      .join('\n      ')}
    state.list.push(frame)
    if (performance.now() - t0 < ${ms} && !state.stop) next()
    else state.done = true
  }
  // Read after each frame is painted, once Resize's observer has run.
  const next = () => ${next}
  next()
`

/** Waits until each named expression has kept its value for half a second. */
export const atRest = async (
  b: Browser,
  reads: Record<string, string>,
  what: string,
): Promise<void> => {
  const read = `[${Object.values(reads)
    .map(
      (expression) =>
        `(() => { try { return ${expression} } catch { return -1 } })()`,
    )
    .join()}].join()`
  const deadline = Date.now() + 30_000
  for (let was = '', since = Date.now(); Date.now() - since < 500; ) {
    if (Date.now() > deadline) throw new Error(`Never at rest: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const now = await value(b, read)
    if (now !== was) since = Date.now()
    was = now
  }
}

export type N14Frame = Record<string, number>

/** The frames strictly between a series' first and last value: it moved over several frames, never in one. */
export const n14MovesSmoothly = (
  frames: N14Frame[],
  key: string,
): { from: number; to: number; between: number; largest: number } => {
  const series = frames.map((frame) => frame[key]!)
  const from = series[0]!
  const to = series.at(-1)!
  const low = Math.min(from, to)
  const high = Math.max(from, to)
  const between = series.filter(
    (value) => value > low + 0.5 && value < high - 0.5,
  ).length
  const largest = Math.max(
    0,
    ...series.slice(1).map((value, n) => Math.abs(value - series[n]!)),
  )
  assert(high - low > 4, `${key} moves: ${from} → ${to}`)
  // A jump leaves no frame in between at any rate; at 60 Hz a move shows two.
  const gaps = frames
    .slice(1)
    .map((frame, n) => frame.t! - frames[n]!.t!)
    .sort((a, b) => a - b)
  const atFrameRate = gaps[Math.floor(gaps.length / 2)]! <= 34
  assert(
    between >= (atFrameRate ? 2 : 1),
    `${key}: only ${between} frames in between: ${frames.map((frame) => `${frame[key]}@${frame.t}`).join(' ')}`,
  )
  // One step is judged only between frames sampled within two 60 Hz frames:
  // under load one sample can span several painted frames of the move.
  const oneFrame = Math.max(
    0,
    ...series
      .slice(1)
      .map((value, n) =>
        frames[n + 1]!.t! - frames[n]!.t! <= 34
          ? Math.abs(value - series[n]!)
          : 0,
      ),
  )
  assert(
    oneFrame < (high - low) * 0.8,
    `${key} moves in one step: ${frames.map((frame) => `${frame[key]}@${frame.t}`).join(' ')}`,
  )
  return { from, to, between, largest }
}

export const frameLog = (
  title: string,
  frames: N14Frame[],
  summary: string[],
): string[] => {
  const keys = Object.keys(frames[0]!)
  return [
    `# ${title}, ${frames.length} frames`,
    keys.join('\t'),
    ...frames.map((frame) => keys.map((key) => frame[key]).join('\t')),
    ...summary,
    '',
  ]
}

/** Waits, for a motion to end or a page to settle. */
export const pause = async (ms = 700): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, ms))

/** Samples `reads` on every frame for `ms` while `act` runs and until `done` holds. */
export const paintedFrames = async (
  page: Browser,
  what: string,
  reads: Record<string, string>,
  ms: number,
  act: () => Promise<void>,
  done: string,
): Promise<N14Frame[]> => {
  await atRest(page, reads, what)
  // Read last among the page's size observers, just before each paint: a
  // read after it can land between an answer drawn and its first paint.
  await page.script(
    n14SampleScript(
      reads,
      ms,
      'requestAnimationFrame(() => { const last = new ResizeObserver(() => { last.disconnect(); read() }); last.observe(document.documentElement) })',
    ),
  )
  await holds(page, 'window.masonN14.list.length >= 3', 'sampling')
  const from = Date.now()
  await act()
  await holds(page, done, what)
  assert(Date.now() - from < ms - 1_000, `${what} within the frames`)
  for (const until = from + ms; Date.now() < until; ) await pause(250)
  await holds(page, 'window.masonN14.done === true', `${what}: frames`)
  return JSON.parse(
    await value(page, 'JSON.stringify(window.masonN14.list)'),
  ) as N14Frame[]
}

/** The newest recording `name` (.mp4) under the daemon's output. */
const recordingOf = (name: string): string => {
  const output = path.join(realpathSync(parent!), 'mason-output')
  const newest = readdirSync(output, { recursive: true, encoding: 'utf8' })
    // A name recorded before gets a number: n17-pool-count-2.mp4.
    .filter((entry) =>
      new RegExp(`^${name}(-\\d+)?\\.mp4$`).test(path.basename(entry)),
    )
    .map((entry) => path.join(output, entry))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
  if (newest == null) throw new Error(`no recording ${name}.mp4`)
  return newest
}
/** That recording, copied to the artifacts as `file`. */
export const keepRecording = (name: string, file: string): void =>
  copyFileSync(recordingOf(name), path.join(artifacts!, file))
/** The recordings `names`, one after another, as `file` in the artifacts; of pages of several sizes, each in the middle of `frame`. */
export const joinRecordings = (
  names: string[],
  file: string,
  frame?: { w: number; h: number },
): void => {
  const size = frame == null ? '' : `${frame.w}:${frame.h}`
  const inputs = names.map((_, n) => `[v${n}]`).join('')
  const framed = names.map(
    (_, n) =>
      `[${n}:v]scale=${size}:force_original_aspect_ratio=decrease,pad=${size}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30[v${n}]`,
  )
  const concat = `concat=n=${names.length}:v=1:a=0`
  execFileSync('ffmpeg', [
    '-y',
    '-loglevel',
    'error',
    ...names.flatMap((name) => ['-i', recordingOf(name)]),
    '-filter_complex',
    frame == null ? concat : `${framed.join(';')};${inputs}${concat}`,
    '-pix_fmt',
    'yuv420p',
    path.join(artifacts!, file),
  ])
}
