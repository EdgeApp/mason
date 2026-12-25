// The browser's viewport end to end: a second DevTools client resizes the
// page of a session, as a test harness's puppeteer does, and taps,
// screenshots, recordings and streams follow it, through this repository's
// JavaScript client (npm/mason) and the mason CLI, on a daemon of the
// script's own with a headless browser.
//
// The script stands alone, as the other scripts here do: Node strips its
// types (Node 22.18 or later runs a .ts file as is). Build the binaries and
// the client first; V4 needs ffmpeg and ffprobe on the PATH:
//
//   make engine-build && (cd npm/mason && npm install && npm run build)
//   cd engine && MASON_CLI_BIN=$PWD/../dist/engine/bin/mason \
//     [MASON_E2E_SCRATCH=<scratch directory, default $TMPDIR/mason-browser-viewport-e2e>] \
//     [MASON_E2E_DAEMON=<name>] [MASON_E2E_DEVICE=<id>] (both, to run two at once) \
//     node e2e/browserViewport.e2e.ts [--only V1,V2,…]
//
// V1 attaches at 390x844 and has the other client resize the page to
// 1440x900: a tap at 1171,100 lands and the screenshot is 1440x900. A second
// pass goes from 1920x1080 to 390x844, where that tap is refused.
// V2 has the other client clear its size, then close its connection: the
// next step gives the page 390x844 back.
// V3 resizes a 3000 px page to 1440x900 at ratio 2: the screenshot is the
// whole page at ratio 2, and the page is still 1440x900 after it.
// V4 records and streams across a resize: both keep the size they started
// at, and the next recording and stream have the new one.
// V5 resizes the page with setViewport from the client, REST, the CLI and a
// flow, each followed by the tap and the screenshot. A bad value answers
// USAGE and changes nothing.
// V6 opens the page with --browser-arg twice: the page has the user agent and the
// window size it names. The profile's flag is USAGE.
//
// Every action is printed as a `$ ` line followed by what it returned. The
// script leaves resized-page.png and recording-across-resize.mp4 in the
// scratch directory, and exits 1 at the end when any scenario failed.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import './cloneRoot.mjs'

const run = promisify(execFile)
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
)
const DAEMON = process.env.MASON_E2E_DAEMON ?? 'browser-viewport-e2e'
const DEVICE = process.env.MASON_E2E_DEVICE ?? 'web-1'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : undefined
}
const bin = process.env.MASON_CLI_BIN ?? ''
if (bin === '') throw new Error('MASON_CLI_BIN is required')
const scratch =
  process.env.MASON_E2E_SCRATCH ??
  path.join(tmpdir(), 'mason-browser-viewport-e2e')
let restAddress = ''
const token = randomBytes(24).toString('hex')
const only = arg('only')
  ?.split(',')
  .map((s) => s.trim())

const started = Date.now()
function say(line: string): void {
  const at = ((Date.now() - started) / 1000).toFixed(1).padStart(6)
  console.log(`+${at}s ${line}`)
}
function show(cmd: string): void {
  console.log(`$ ${cmd}`)
}
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

// --- the page ----------------------------------------------------------------

const pageHTML = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Viewport</title>
<style>
  body { margin: 0; font: 24px/1.6 sans-serif; background: #eef3fb; color: #111 }
  main { padding: 24px }
  .dot { position: absolute; width: 24px; height: 24px; margin: -12px 0 0 -12px; border-radius: 50%; background: #d11 }
</style></head>
<body><main><h1>Viewport</h1><p id="size"></p><p id="tap">no tap yet</p></main>
<script>
if (location.pathname === '/tall') document.body.style.height = '3000px'
let last = ''
const size = () => innerWidth + 'x' + innerHeight + ' at ratio ' + devicePixelRatio
const draw = () => (document.getElementById('size').textContent = size())
draw()
addEventListener('resize', draw)
addEventListener('click', (e) => {
  last = e.clientX + ',' + e.clientY
  document.getElementById('tap').textContent = 'tapped at ' + last
  // One dot, the last tap's: an older one past the page's edge would widen
  // the page, and so its whole-page screenshot.
  const dot = document.querySelector('.dot') ?? document.createElement('div')
  dot.className = 'dot'
  dot.style.left = e.pageX + 'px'
  dot.style.top = e.pageY + 'px'
  document.body.append(dot)
})
</script></body></html>`

let server: Server
let pageURL = ''

async function servePage(): Promise<void> {
  server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(pageHTML)
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const addr = server.address()
  pageURL = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
}

/** A port nothing listens on, for the daemon's REST listener. */
async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => {
    probe.listen(0, '127.0.0.1', resolve)
  })
  const addr = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return typeof addr === 'object' && addr ? addr.port : 0
}

// --- the session -------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
let mason: any
let dev: any
/* eslint-enable @typescript-eslint/no-explicit-any */
let profile = ''

async function attach(windowSize: string, page = '/'): Promise<void> {
  profile = await mkdtemp(path.join(scratch, 'profile-'))
  show(
    `mason.attach({ platform: 'web', extra: { windowSize: '${windowSize}' } })`,
  )
  dev = await mason.attach({
    device: DEVICE,
    platform: 'web',
    extra: { windowSize, userDataDir: profile },
  })
  await dev.openLink(pageURL + page)
  assert.equal((await readPage()).split(' ')[0], windowSize)
}

async function detach(): Promise<void> {
  other?.close()
  other = undefined
  await dev?.detach().catch(() => undefined)
  dev = undefined
  if (profile !== '') await rm(profile, { recursive: true, force: true })
  profile = ''
}

/** The page's size and ratio, as a step reads them. */
async function readPage(): Promise<string> {
  const { data } = await dev.evalBrowserScript({ script: 'return size()' })
  console.log(`  the page: ${data}`)
  return data
}

/** Posts a command to the daemon's REST API and answers its result. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function rest(command: string, body: string): Promise<any> {
  const res = await fetch(
    `http://${restAddress}/v1/devices/${DEVICE}/commands/${command}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body,
    },
  )
  return await res.json()
}

/** Taps a point and answers the tap the page saw, or the refusal. */
async function tap(point: string): Promise<string> {
  show(`dev.tapOnPoint({ point: '${point}' })`)
  let answer: string
  try {
    await dev.tapOnPoint({ point })
    answer = (await dev.evalBrowserScript({ script: 'return last' })).data
  } catch (err) {
    answer = `refused: ${(err as Error).message}`
  }
  console.log(`  ${answer}`)
  return answer
}

/** Takes a screenshot, saves it and answers its size. */
async function screenshot(name: string): Promise<string> {
  show(`dev.screenshot() > ${name}`)
  const png = Buffer.from(await dev.screenshot())
  await writeFile(path.join(scratch, name), png)
  const size = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`
  console.log(`  ${size}`)
  return size
}

// --- the other DevTools client -----------------------------------------------

/** A DevTools session on the page, as another tool holds one. */
class OtherClient {
  private nextId = 1
  private sessionId: string | undefined
  private readonly waiting = new Map<number, (msg: any) => void>() // eslint-disable-line @typescript-eslint/no-explicit-any

  private readonly ws: WebSocket

  constructor(ws: WebSocket) {
    this.ws = ws
    ws.addEventListener('message', (e) => {
      const msg = JSON.parse(String(e.data))
      this.waiting.get(msg.id)?.(msg)
      this.waiting.delete(msg.id)
    })
  }

  static async connect(): Promise<OtherClient> {
    const file = path.join(profile, 'DevToolsActivePort')
    const [port, browser] = (await readFile(file, 'utf8')).trim().split('\n')
    const ws = new WebSocket(`ws://127.0.0.1:${port}${browser}`)
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve())
      ws.addEventListener('error', () =>
        reject(new Error('no DevTools connection')),
      )
    })
    const client = new OtherClient(ws)
    const { targetInfos } = await client.send('Target.getTargets')
    const page = targetInfos.find(
      (t: { type: string; url: string }) =>
        t.type === 'page' && t.url.startsWith(pageURL),
    )
    const { sessionId } = await client.send('Target.attachToTarget', {
      targetId: page.targetId,
      flatten: true,
    })
    client.sessionId = sessionId
    return client
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async send(method: string, params: object = {}): Promise<any> {
    const id = this.nextId++
    const answer = new Promise<any>((resolve) => this.waiting.set(id, resolve)) // eslint-disable-line @typescript-eslint/no-explicit-any
    this.ws.send(
      JSON.stringify({ id, method, params, sessionId: this.sessionId }),
    )
    const { result, error } = await answer
    if (error !== undefined) throw new Error(`${method}: ${error.message}`)
    return result
  }

  /** What the page reports to this client, with no step in between. */
  async size(): Promise<string> {
    const { result } = await this.send('Runtime.evaluate', {
      expression: 'size()',
    })
    return result.value
  }

  async resize(width: number, height: number, ratio = 1): Promise<void> {
    show(`other client: resize to ${width}x${height} at ratio ${ratio}`)
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: ratio,
      mobile: false,
    })
    const want = `${width}x${height} at ratio ${ratio}`
    for (let i = 0; i < 100 && (await this.size()) !== want; i++)
      await sleep(20)
    assert.equal(await this.size(), want)
  }

  close(): void {
    this.ws.close()
  }
}
let other: OtherClient | undefined

// --- videos ------------------------------------------------------------------

async function videoSize(file: string): Promise<string> {
  const { stdout } = await run('ffprobe', [
    ...['-v', 'error', '-select_streams', 'v:0'],
    ...['-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', file],
  ])
  const size = stdout.trim().split('\n')[0]
  console.log(`  ${path.basename(file)}: ${size}`)
  return size
}

/** Records while body runs and answers the file. */
async function record(
  name: string,
  body: () => Promise<void>,
): Promise<string> {
  show(`dev.startRecording('${name}')`)
  await dev.startRecording(name)
  await sleep(500)
  await body()
  await sleep(1000)
  show('dev.stopRecording()')
  const { data } = await dev.stopRecording(name)
  const saved = path.join(scratch, `${name}.mp4`)
  await writeFile(saved, Buffer.from(await dev.artifact(data.path)))
  return saved
}

/** Runs `mason stream` for 5 s, body once it has started. */
async function stream(
  name: string,
  body: () => Promise<void>,
): Promise<string> {
  const file = path.join(scratch, `${name}.mp4`)
  const argv = ['stream', '--device', DEVICE, '-n', DAEMON, '--duration', '5']
  show(`mason ${argv.join(' ')} -o ${name}.mp4`)
  const child = spawn(bin, [...argv, '-o', file], {
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const code = new Promise((resolve) => child.on('close', resolve))
  await sleep(2000)
  await body()
  assert.equal(await code, 0, stderr)
  return file
}

// --- scenarios ---------------------------------------------------------------

const scenarios: Record<string, () => Promise<void>> = {
  V1: async () => {
    await attach('390x844')
    other = await OtherClient.connect()
    await other.resize(1440, 900)
    const tapped = await tap('1171, 100')
    const size = await screenshot('resized-page.png')
    assert.equal(tapped, '1171,100')
    assert.equal(size, '1440x900')
    await detach()

    await attach('1920x1080')
    other = await OtherClient.connect()
    await other.resize(390, 844)
    assert.equal(await screenshot('narrower-page.png'), '390x844')
    assert.match(await tap('1171, 100'), /^refused: .*0-390/)
    assert.equal(await tap('200, 400'), '200,400')
  },

  V2: async () => {
    await attach('390x844')
    for (const how of ['clears its size', 'closes its connection']) {
      other = await OtherClient.connect()
      await other.resize(1440, 900)
      assert.equal(await tap('200, 400'), '200,400')
      show(`other client: ${how}`)
      if (how === 'clears its size')
        await other.send('Emulation.clearDeviceMetricsOverride')
      else other.close()
      await sleep(500)
      await tap('200, 400')
      assert.equal(await readPage(), '390x844 at ratio 1')
      assert.equal(await screenshot('let-go.png'), '390x844')
      other.close()
    }
  },

  V3: async () => {
    await attach('390x844', '/tall')
    other = await OtherClient.connect()
    await other.resize(1440, 900, 2)
    const { data } = await dev.evalBrowserScript({
      script: "return document.documentElement.clientWidth + ''",
    })
    // A desktop page's scrollbar takes its width off the layout.
    console.log(`  the layout is ${data} px wide`)
    assert.equal(await screenshot('tall-page.png'), `${Number(data) * 2}x6000`)
    assert.equal(await other.size(), '1440x900 at ratio 2')
  },

  V4: async () => {
    await attach('390x844')
    other = await OtherClient.connect()
    const resize = async (): Promise<void> => {
      await other?.resize(1440, 900)
      await tap('1171, 100')
    }
    const across = await record('recording-across-resize', async () => {
      // A still page sends no frame: this one shows it at 390x844.
      await tap('200, 400')
      await sleep(1000)
      await resize()
    })
    assert.equal(await videoSize(across), '390x844')
    const after = await record('recording-after-resize', async () => {
      await tap('700, 300')
    })
    assert.equal(await videoSize(after), '1440x900')

    await other.resize(390, 844)
    await tap('200, 400')
    assert.equal(
      await videoSize(await stream('stream-across', resize)),
      '390x844',
    )
    say('the shared stream ends 10 s after its last viewer')
    await sleep(12_000)
    const next = await stream('stream-after', async () => {
      await tap('700, 300')
    })
    assert.equal(await videoSize(next), '1440x900')
  },

  V5: async () => {
    await attach('390x844')
    const viewport = { width: 1440, height: 900 }
    const cli = async (...args: string[]): Promise<void> => {
      const argv = [DEVICE, ...args, '-n', DAEMON]
      show(`mason device ${argv.join(' ')}`)
      console.log(`  ${(await run(bin, ['device', ...argv])).stdout.trim()}`)
    }
    const flow = path.join(scratch, 'set-viewport.yaml')
    await writeFile(
      flow,
      'url: about:blank\n---\n- setViewport:\n    width: 1440\n    height: 900\n',
    )
    const surfaces: Record<string, () => Promise<unknown>> = {
      client: async () => {
        show(`dev.setViewport(${JSON.stringify(viewport)})`)
        await dev.setViewport(viewport)
      },
      REST: async () => {
        const body = JSON.stringify(viewport)
        show(`POST /v1/devices/${DEVICE}/commands/setViewport ${body}`)
        const answer = await rest('setViewport', body)
        assert.equal(answer.ok, true, JSON.stringify(answer))
      },
      CLI: async () => {
        await cli('setViewport', '--width', '1440', '--height', '900')
      },
      flow: async () => {
        await cli('run', flow)
      },
    }
    for (const [name, resize] of Object.entries(surfaces)) {
      say(name)
      await dev.setViewport({ width: 390, height: 844 })
      await dev.openLink(pageURL)
      assert.equal(await readPage(), '390x844 at ratio 1')
      await resize()
      assert.equal(await readPage(), '1440x900 at ratio 1')
      assert.equal(await tap('1171, 100'), '1171,100')
      assert.equal(await screenshot(`set-viewport-${name}.png`), '1440x900')
    }
    say('bad values')
    for (const body of [
      '{"width": 0, "height": 900}',
      '{"width": 390.5, "height": 844}',
      '{"width": 390}',
      '{"width": 390, "height": 844, "deviceScaleFactor": 6}',
      '{"width": 390, "height": 844, "scale": 2}',
      '"390x844"',
    ]) {
      show(`POST /v1/devices/${DEVICE}/commands/setViewport ${body}`)
      const { error } = await rest('setViewport', body)
      console.log(`  ${error?.code}: ${error?.message}`)
      assert.equal(error?.code, 'USAGE')
    }
    assert.equal(await readPage(), '1440x900 at ratio 1')
  },

  V6: async () => {
    // A command on a device that is not attached attaches it first.
    const openWith = async (...args: string[]): Promise<string> => {
      const argv = ['device', DEVICE, 'openLink', pageURL, '-p', 'web', ...args]
      show(`mason ${argv.join(' ')} -n ${DAEMON}`)
      try {
        return (await run(bin, [...argv, '-n', DAEMON])).stdout.trim()
      } catch (err) {
        const { code, stderr } = err as { code: number; stderr: string }
        return `exit ${code}: ${stderr.trim()}`
      }
    }
    const refused = await openWith('--browser-arg=--user-data-dir=/x')
    console.log(`  ${refused}`)
    assert.match(refused, /^exit 2: .*--user-data-dir/)
    const opened = await openWith(
      '--browser-arg=--user-agent=Viewport/1.0',
      '--browser-arg=--window-size=1440,900',
    )
    console.log(`  ${opened}`)
    assert.match(opened, /openLink/)
    dev = await mason.attach({ device: DEVICE })
    const { data } = await dev.evalBrowserScript({
      script: "return navigator.userAgent + ', outerWidth ' + outerWidth",
    })
    console.log(`  the page: ${data}`)
    assert.equal(data, 'Viewport/1.0, outerWidth 1440')
  },
}

// --- main --------------------------------------------------------------------

async function main(): Promise<void> {
  for (const id of only ?? [])
    if (scenarios[id] === undefined) throw new Error(`no scenario ${id}`)
  await mkdir(scratch, { recursive: true, mode: 0o700 })
  const client = await import(
    pathToFileURL(
      path.join(repoRoot, 'npm', 'mason', 'dist', 'esm', 'index.js'),
    ).href
  )
  await servePage()
  restAddress = `127.0.0.1:${await freePort()}`
  let failures = 0
  try {
    show(`Mason.connect({ name: '${DAEMON}' })`)
    mason = await client.Mason.connect({
      hub: false,
      name: DAEMON,
      http: restAddress,
      token,
    })
    if (!mason.started)
      throw new Error(`a daemon named ${DAEMON} is already running; stop it`)
    for (const [id, body] of Object.entries(scenarios)) {
      if (only !== undefined && !only.includes(id)) continue
      console.log(`\n=== ${id}`)
      const t0 = Date.now()
      try {
        await body()
        say(`PASS ${id} (${Date.now() - t0} ms)`)
      } catch (error) {
        failures++
        say(
          `FAIL ${id}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      await detach()
    }
  } catch (error) {
    failures++
    say(`FAIL setup: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    if (mason?.started === true) await mason.shutdown().catch(() => undefined)
    server.close()
  }
  say(
    failures === 0 ? 'all scenarios passed' : `${failures} scenario(s) failed`,
  )
  process.exit(failures === 0 ? 0 : 1)
}

await main()
