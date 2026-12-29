// Browser devices end to end: two maestro-d hubs on this machine, linked as
// a mesh, each offering headless Chrome browsers from its config.json
// (`browsers`), driven through this repository's JavaScript client
// (npm/maestro-d) over the hubs' REST listeners.
//
//   hub A  {"browsers": {"hevc": 1}}               browser-hevc-1
//   hub B  {"browsers": {"generic": 2, "gpu": 1}}  browser-generic-1, -2, browser-gpu-1
//
// The script stands alone, as the other scripts here do: Node strips its
// types (Node 22.18 or later runs a .ts file as is). Build the binaries and
// the client first:
//
//   make engine-build && (cd engine/npm/maestro-d && npm install && npm run build)
//   cd engine && MAESTRO_D_BIN=$PWD/../dist/engine/bin/maestro-d \
//     MAESTRO_D_HUB_BIN=$PWD/../dist/engine/bin/maestro-d-hub \
//     [MAESTRO_D_SCRATCH=<scratch directory, default $TMPDIR/maestro-d-browser-e2e>] \
//     [MAESTRO_D_HUB_PORTS=<two free ports, default 7520,7521>] \
//     node e2e/browserDevices.e2e.ts [--only B1,B3,…]
//
// B5 streams a browser on B live through A for 8 s. B6 leases a browser on
// B through A, emulates every device setting (setDeviceEmulation) on its
// page and in a new tab, resets, and sets them again before the release: the
// next lease of that browser has none of them.
//
// B7 to B9 read the network log of browsers on B through A. B7 taps, then
// reads the POST and its 201, waits for a failure and for its retry, and
// checks that the credentials it sent are in no file of the hubs. B8 leases
// two browsers in one WebSocket room and reads each one's messages. B9
// waits for the network to be idle beside the open socket.
//
// B10 leases a browser on B through A and resizes it with setViewport: a tap
// past its first width lands, and the screenshot has the new size. An attach
// of it that names launch flags is FORBIDDEN.
//
// B11 leases a browser on B through A and works in a sandboxed, cross-origin
// iframe of a page (switchFrame): the next lease of that browser starts on
// the page.
//
// B12 leases a browser on B through A with two init scripts, a marker as text
// and a fake microphone from a file the client uploads, and the page as the
// start URL. The page's first script has both there, after openLink and in a
// tab the page opens, and addInitScript with a file follows from the next
// document. An attach that names a path or a flowDir on the hub's machine is
// FORBIDDEN, and the next lease of the browser runs none of the scripts.
//
// The test page is served from this machine, whose own addresses a remote
// caller's browser device never reaches, so the hubs start with the test
// switch MAESTRO_D_BROWSER_ALLOW_HOST_PORTS naming the address and the ports
// of the page and of the document B11 embeds only. B4 checks that a second
// listener on the same address, at another port, is still refused.
//
// The machine needs Google Chrome (or MAESTRO_D_BROWSER) with a GPU and
// HEVC decoding, as a Mac has, and FFmpeg and ffprobe on PATH. Every listing and
// selector here is scoped to the web platform, and the hubs get a usbmuxd
// address that does not exist, so nothing in the run reaches a phone
// attached to the machine.
//
// Every action is printed as a `$ ` line followed by what it returned, so
// the output is the scenario's log. The script exits 1 at the end when any
// scenario failed.
import assert from 'node:assert/strict'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { WebSocketServer } from 'ws'

import './cloneRoot.mjs'

const run = promisify(execFile)
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function required(key: string): string {
  const v = process.env[key]
  if (v == null || v === '') throw new Error(`${key} is required`)
  return v
}
const bin = required('MAESTRO_D_BIN')
const hubBin =
  process.env.MAESTRO_D_HUB_BIN ?? path.join(path.dirname(bin), 'maestro-d-hub')
const clientRoot =
  process.env.MAESTRO_D_CLIENT_ROOT ?? path.join(repoRoot, 'npm', 'maestro-d')
const scratch =
  process.env.MAESTRO_D_SCRATCH ?? path.join(tmpdir(), 'maestro-d-browser-e2e')
const [portA, portB] = (process.env.MAESTRO_D_HUB_PORTS ?? '7520,7521')
  .split(',')
  .map(Number)
const onlyArg = process.argv.indexOf('--only')
const only =
  onlyArg > 0
    ? new Set(process.argv[onlyArg + 1].split(',').map((s) => s.trim()))
    : null

const started = Date.now()
// pageHost is this machine's LAN address, which the log never prints.
let pageHost = ''
function redact(line: string): string {
  return pageHost === '' ? line : line.split(pageHost).join('<this machine>')
}
function say(line: string): void {
  console.log(
    redact(
      `+${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s ${line}`,
    ),
  )
}
function show(cmd: string): void {
  console.log(redact(`$ ${cmd}`))
}
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

// --- the client --------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
interface Client {
  MaestroD: {
    connect: (opts: {
      hub: string
      token: string
      name?: string
    }) => Promise<any>
  }
  isMaestroError: (err: unknown, code?: string) => boolean
}
let client: Client
let md: any // hub A, as a client sees it
/* eslint-enable @typescript-eslint/no-explicit-any */

async function call<T>(label: string, fn: () => Promise<T>): Promise<T> {
  show(label)
  const value = await fn()
  if (value !== undefined) {
    const text = Buffer.isBuffer(value)
      ? `<${value.length} bytes>`
      : JSON.stringify(value, null, 2)
    console.log(redact(text.length > 2000 ? `${text.slice(0, 2000)}…` : text))
  }
  return value
}

async function callFails(
  label: string,
  fn: () => Promise<unknown>,
  code: string,
): Promise<void> {
  show(label)
  try {
    await fn()
  } catch (err) {
    const e = err as { code?: string; message?: string }
    console.log(
      redact(`  rejected ${e.code ?? '?'}: ${e.message ?? String(err)}`),
    )
    assert.ok(
      client.isMaestroError(err, code),
      `want ${code}, got ${e.code ?? String(err)}`,
    )
    return
  }
  assert.fail(`${label} succeeded; want ${code}`)
}

// --- the hubs ----------------------------------------------------------------

const homeA = path.join(scratch, 'hub-a')
const homeB = path.join(scratch, 'hub-b')
const clientHome = path.join(scratch, 'client')
const hubs: ChildProcess[] = []
let token = ''

async function startHub(
  name: string,
  home: string,
  port: number,
  browsers: Record<string, number>,
  peer?: number,
): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 })
  const config = path.join(home, 'config.json')
  await writeFile(config, JSON.stringify({ browsers }), { mode: 0o600 })
  show(`cat ${config}`)
  console.log(JSON.stringify({ browsers }))
  const args = [
    'start',
    '--foreground',
    '--name',
    name,
    '--listen',
    `127.0.0.1:${port}`,
    '--no-mdns',
    '--token-file',
    path.join(scratch, 'token'),
    '--peer-token-file',
    path.join(scratch, 'peer'),
    '--config',
    config,
  ]
  if (peer !== undefined) args.push('--peer', `127.0.0.1:${peer}`)
  show(
    `MAESTRO_D_HOME=${home} USBMUXD_SOCKET_ADDRESS=<no such socket> MAESTRO_D_BROWSER_ALLOW_HOST_PORTS=${allowHostPorts} ${path.basename(hubBin)} ${args.join(' ')} &`,
  )
  const log = path.join(scratch, `hub-${name}.log`)
  const out = await import('node:fs').then((fs) => fs.openSync(log, 'w'))
  const child = spawn(hubBin, args, {
    env: {
      ...process.env,
      MAESTRO_D_HOME: home,
      USBMUXD_SOCKET_ADDRESS: path.join(scratch, 'no-usbmuxd.sock'),
      MAESTRO_D_BROWSER_ALLOW_HOST_PORTS: allowHostPorts,
    },
    stdio: ['ignore', out, out],
  })
  hubs.push(child)
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null)
      throw new Error(
        `hub ${name} exited ${child.exitCode}: ${await readFile(log, 'utf8')}`,
      )
    const ok = await fetch(`http://127.0.0.1:${port}/v1/devices?platform=web`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((r) => r.ok)
      .catch(() => false)
    if (ok) {
      say(`hub ${name} answers on 127.0.0.1:${port} (log ${log})`)
      return
    }
    await sleep(500)
  }
  throw new Error(`hub ${name} did not answer on ${port}`)
}

async function stopHubs(): Promise<void> {
  for (const child of hubs) {
    if (child.exitCode !== null) continue
    show(`kill -TERM ${child.pid ?? '?'}`)
    child.kill('SIGTERM')
    for (let i = 0; i < 40 && child.exitCode === null; i++) await sleep(250)
    if (child.exitCode === null) child.kill('SIGKILL')
  }
}

/** The profile root a hub's browsers use: os.TempDir()/mason-browsers-<hash of its home>. */
function profileRoot(home: string): string {
  return path.join(
    process.env.TMPDIR ?? tmpdir(),
    `mason-browsers-${createHash('sha256').update(home).digest('hex').slice(0, 12)}`,
  )
}

async function entries(dir: string): Promise<string[]> {
  show(`ls ${dir}`)
  const names = await readdir(dir).catch(() => [] as string[])
  console.log(names.length > 0 ? names.join('\n') : '  (empty)')
  return names
}

// --- the page ----------------------------------------------------------------

let page: Server
let pageURL = ''
// other is a second listener on the page's address, at a port the test
// switch does not name: a browser device must not reach it.
let other: Server
let otherURL = ''
// embed serves the document of B11's iframe, at an origin of its own.
let embed: Server
let embedURL = ''
// allowHostPorts is the hubs' MAESTRO_D_BROWSER_ALLOW_HOST_PORTS: the
// page's and the embed's address and ports, nothing else.
let allowHostPorts = ''

async function listen(server: Server, host: string): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, host, resolve))
  const addr = server.address()
  return typeof addr === 'object' && addr ? addr.port : 0
}

// Made-up credentials the network page sends: only the caller may see them.
const secrets = {
  cookie: `cookie-${randomBytes(8).toString('hex')}`,
  bearer: `bearer-${randomBytes(8).toString('hex')}`,
  body: `body-${randomBytes(8).toString('hex')}`,
}

const networkPage = `<!doctype html><title>Network</title>
<body style="font:24px sans-serif">
<button onclick="send()">Send</button> <button onclick="retry()">Retry</button>
<p>Ready</p>
<script>
const say = (text) => { document.querySelector('p').textContent = text }
document.cookie = 'session=${secrets.cookie}'
async function send() {
  const headers = { authorization: 'Bearer ${secrets.bearer}' }
  const r = await fetch('/api/items', { method: 'POST', headers, body: '${secrets.body}' })
  say('Saved ' + (await r.json()).id)
}
async function retry(n = 0) {
  try { await (await fetch('/api/flaky')).json(); say('Done') } catch { if (n < 3) setTimeout(retry, 300, n + 1) }
}
function join() {
  window.room = new WebSocket('ws://' + location.host + '/room')
  return new Promise((resolve) => { room.onopen = () => resolve('joined') })
}
</script></body>`

// Its first script records what it sees: the marker of an init script, and
// the track getUserMedia gives it.
const initScriptPage = `<!doctype html><title>Init scripts</title>
<script>
const marker = String(window.__marker)
window.seen = Promise.resolve(navigator.mediaDevices?.getUserMedia({ audio: true })).then((stream) => ({
  marker, microphone: stream?.getAudioTracks()[0].label ?? 'none' }))
</script>
<body style="font:24px sans-serif"><a href="/init?tab" target="_blank">Open a tab</a></body>`

async function servePage(): Promise<void> {
  let tries = 0
  page = createServer((req, res) => {
    const path = req.url ?? '/'
    if (path.startsWith('/api/') || path.startsWith('/slow')) {
      req.resume()
      const json = (status: number, body: object): void => {
        res.writeHead(status, {
          'Content-Type': 'application/json',
          Device: 'browser-generic-1', // a hub must not rewrite it
        })
        res.end(JSON.stringify(body))
      }
      if (path === '/api/items') json(201, { id: 7 })
      else if (path === '/api/flaky') {
        // The first request breaks off, its retry is answered.
        if (tries++ % 2 === 0) {
          res.writeHead(200, { 'Content-Length': '100' })
          res.write('{')
          setTimeout(() => res.destroy(), 50)
        } else json(200, { ok: true })
      } else if (path === '/slow') setTimeout(() => json(200, {}), 1000)
      return // /slow/never gets no answer
    }
    if (path === '/network' || path.startsWith('/init')) {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end(path === '/network' ? networkPage : initScriptPage)
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html' })
    if (req.url === '/embedding') {
      res.end(`<!doctype html><title>Embedding page</title>
<p>Balance on the page: 7</p><div style="height:900px"></div>
<iframe sandbox="allow-scripts" width="420" height="260" src="${embedURL}"></iframe>`)
      return
    }
    res.end(`<!doctype html><html><head><title>Browser devices</title></head>
<body style="margin:0;background:#1d4ed8;color:white;font:32px sans-serif">
<h1 id="title">Browser devices e2e</h1>
<canvas id="c" width="400" height="200"></canvas>
<div style="height:3000px;background:linear-gradient(#1d4ed8,#f59e0b)"></div>
<script>
let t = 0
setInterval(() => { const g = document.getElementById('c').getContext('2d'); g.fillStyle = 'hsl(' + (t++ * 7 % 360) + ',80%,50%)'; g.fillRect(0, 0, 400, 200) }, 50)
</script></body></html>`)
  })
  // The room: each message goes to everyone else in it.
  const room = new WebSocketServer({ server: page, path: '/room' })
  room.on('connection', (socket) => {
    socket.on('message', (data) => {
      for (const peer of room.clients)
        if (peer !== socket) peer.send(data.toString())
    })
  })
  // The page is served on this machine's first non-loopback IPv4
  // address, which the hubs' test switch exempts at the page's port only.
  const host = Object.values(networkInterfaces())
    .flat()
    .find((a) => a != null && a.family === 'IPv4' && !a.internal)?.address
  if (host == null)
    throw new Error(
      'the page needs a non-loopback IPv4 address on this machine',
    )
  pageHost = host
  const port = await listen(page, host)
  pageURL = `http://${host}:${port}/`
  embed = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(`<!doctype html><title>Embedded</title><p>Balance in the embed: 42</p>
<button id="press" onclick="this.textContent = 'Pressed'">Press me</button>
<input id="city" onchange="document.title = 'City ' + this.value">`)
  })
  const embedPort = await listen(embed, host)
  embedURL = `http://${host}:${embedPort}/`
  allowHostPorts = `${host}:${port},${host}:${embedPort}`
  say(`page served at ${pageURL}`)
  other = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(
      '<!doctype html><title>Not for browser devices</title><h1>Not for browser devices</h1>',
    )
  })
  otherURL = `http://${host}:${await listen(other, host)}/`
  say(`second listener at ${otherURL}, not allowed`)
}

/**
 * The WebGL renderer the page sees, or "no WebGL": a function body, as
 * evalBrowserScript runs its script inside an async function.
 */
const rendererScript = `const gl = document.createElement('canvas').getContext('webgl')
if (!gl) return 'no WebGL'
const ext = gl.getExtension('WEBGL_debug_renderer_info')
return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER))`

function softwareRenderer(r: string): boolean {
  return r === 'no WebGL' || /swiftshader/i.test(r)
}

// --- scenarios ---------------------------------------------------------------

const scenarios: Array<[string, () => Promise<void>]> = []
function scenario(id: string, body: () => Promise<void>): void {
  scenarios.push([id, body])
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const held: Record<string, any> = {}
/* eslint-enable @typescript-eslint/no-explicit-any */

const want: Record<string, string[]> = {
  'browser-hevc-1@a': ['gpu', 'videoDecode', 'hevc'],
  'browser-generic-1@b': [],
  'browser-generic-2@b': [],
  'browser-gpu-1@b': ['gpu'],
}

async function browsersListed(): Promise<void> {
  for (let i = 0; i < 120; i++) {
    const list: Array<{ id: string }> = await md.devices({ platform: 'web' })
    if (Object.keys(want).every((w) => list.some((d) => d.id === w))) break
    await sleep(1000)
  }
}

scenario('B1', async () => {
  // Each hub probes its Chrome at start; its browsers are listed once
  // the probe answers.
  let list: Array<{
    id: string
    features?: string[]
    kind?: string
    model?: string
    state?: string
    ready?: boolean
  }> = []
  for (let i = 0; i < 120; i++) {
    list = await md.devices({ platform: 'web' })
    if (Object.keys(want).every((id) => list.some((d) => d.id === id))) break
    await sleep(1000)
  }
  await call(`devices({platform: 'web'})`, async () =>
    list.map((d) => ({
      id: d.id,
      kind: d.kind,
      model: d.model,
      features: d.features ?? [],
      state: d.state,
      ready: d.ready,
    })),
  )
  for (const [id, features] of Object.entries(want)) {
    const d = list.find((x) => x.id === id)
    assert.ok(d, `${id} is not listed`)
    assert.equal(d.kind, 'browser', `${id} kind`)
    assert.deepEqual(d.features ?? [], features, `${id} features`)
  }
  assert.equal(
    list.filter((d) => d.id.startsWith('browser-')).length,
    4,
    'want exactly four browsers',
  )
})

scenario('B2', async () => {
  show(`lease({select: {platform: 'web', features: ['gpu']}})`)
  held.gpu = await md.lease({ select: { platform: 'web', features: ['gpu'] } })
  console.log(`  got ${held.gpu.id}`)
  assert.equal(held.gpu.id, 'browser-gpu-1@b', 'the least capable gpu browser')
  show(`lease({select: {platform: 'web', features: ['gpu']}, attach: false})`)
  held.hevc = await md.lease({
    select: { platform: 'web', features: ['gpu'] },
    attach: false,
  })
  console.log(`  got ${held.hevc.id}`)
  assert.equal(held.hevc.id, 'browser-hevc-1@a', 'the second gpu lease')
  await callFails(
    `lease({select: {platform: 'web', features: ['gpu']}, attach: false})`,
    async () =>
      await md.lease({
        select: { platform: 'web', features: ['gpu'] },
        attach: false,
      }),
    'DEVICE_IN_USE',
  )
  show(`lease({select: {platform: 'web'}})`)
  held.generic = await md.lease({ select: { platform: 'web' } })
  console.log(`  got ${held.generic.id}`)
  assert.match(
    held.generic.id,
    /^browser-generic-[12]@b$/,
    'a plain web lease gets a Generic browser',
  )
})

scenario('B3', async () => {
  const m = held.gpu
  assert.ok(m, 'B2 holds no gpu lease')
  const flow = path.join(scratch, 'b3.yaml')
  await writeFile(
    flow,
    `url: ${pageURL}
---
- openLink: ${pageURL}
- assertVisible: Browser devices e2e
- evalBrowserScript:
    script: |
${rendererScript
  .split('\n')
  .map((l) => `      ${l}`)
  .join('\n')}
    output: renderer
- assertTrue: \${renderer != 'no WebGL' && !/swiftshader/i.test(renderer)}
- takeScreenshot: b3-gpu
`,
  )
  show(`cat ${flow}`)
  console.log(redact(await readFile(flow, 'utf8')))
  const res = await call(`${m.id}.flow({file: 'b3.yaml'})`, async () => {
    const r = await m.flow({ file: flow })
    return {
      step: r.step,
      durationMs: r.durationMs,
      message: r.message,
      outputs: r.outputs,
    }
  })
  assert.ok(res, 'the flow returned nothing')
  const renderer = await call(
    `${m.id}.evalBrowserScript(<WebGL renderer>)`,
    async () =>
      (await m.evalBrowserScript({ script: rendererScript })).data as string,
  )
  assert.ok(
    typeof renderer === 'string' && !softwareRenderer(renderer),
    `the gpu browser renders in software: ${renderer}`,
  )
  const shot = await call(
    `${m.id}.screenshot()`,
    async () => await m.screenshot(),
  )
  assert.equal(shot.subarray(1, 4).toString('latin1'), 'PNG')
  await writeFile(path.join(scratch, 'b3-screenshot.png'), shot)
  const rec = await call(
    `${m.id}.command('startRecording', 'b3')`,
    async () => (await m.command('startRecording', 'b3')).data,
  )
  await sleep(3000)
  const stopped = (await call(
    `${m.id}.command('stopRecording')`,
    async () => (await m.command('stopRecording')).data,
  )) as { path?: string } | string
  const rel =
    typeof stopped === 'string' ? stopped : (stopped?.path ?? String(rec))
  const file = path.join(scratch, 'b3-recording.mp4')
  await writeFile(file, await m.artifact(rel))
  const args = [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=codec_name,width,height',
    '-of',
    'json',
    file,
  ]
  show(`ffprobe ${args.join(' ')}`)
  const probe = (await run('ffprobe', args)).stdout
  console.log(probe.trim())
  const stream = (
    JSON.parse(probe) as { streams: Array<{ codec_name: string }> }
  ).streams[0]
  assert.equal(stream?.codec_name, 'h264', 'the recording is not H.264')
  const local = await entries(scratch)
  console.log(
    `  takeScreenshot output fetched: ${local.some((n) => n.startsWith('b3-gpu')) ? 'yes' : 'no'}`,
  )
})

scenario('B4', async () => {
  const m = held.gpu
  assert.ok(m, 'B2 holds no gpu lease')
  const root = profileRoot(homeB)
  const before = await entries(root)
  console.log(`  ${m.id} lease ${m.lease?.id ?? '?'}`)
  const mine = before.filter(
    (n) => (m.lease?.id ?? '').includes(n) || n.includes(m.lease?.id ?? '\0'),
  )
  assert.equal(
    mine.length,
    1,
    `no profile for lease ${m.lease?.id ?? '?'} under ${root}`,
  )
  const dir = path.join(root, mine[0])
  show(`stat ${dir}`)
  console.log(
    `  directory, mode ${((await stat(dir)).mode & 0o777).toString(8)}`,
  )
  await call(`${m.id}.release()`, async () => await m.release())
  delete held.gpu
  let gone = false
  for (let i = 0; i < 20 && !gone; i++) {
    gone = await stat(dir).then(
      () => false,
      () => true,
    )
    if (!gone) await sleep(250)
  }
  await entries(root)
  assert.ok(gone, `${dir} is still there after release`)

  const g = held.generic
  assert.ok(g, 'B2 holds no Generic lease')
  await call(`${g.id}.openLink('${pageURL}')`, async () => {
    await g.openLink(pageURL)
  })
  const renderer = await call(
    `${g.id}.evalBrowserScript(<WebGL renderer>)`,
    async () =>
      (await g.evalBrowserScript({ script: rendererScript })).data as string,
  )
  assert.ok(
    softwareRenderer(renderer),
    `the Generic browser has a GPU: ${renderer}`,
  )
  // Nothing on the host's loopback: not the hub's own listener, by
  // openLink or from the page.
  const hubURL = `http://127.0.0.1:${portA}/v1/viewer`
  const opened = await call(
    `${g.id}.openLink('${hubURL}')`,
    async () =>
      await g.openLink(hubURL).then(
        () => 'opened',
        (e: unknown) => `refused: ${String(e)}`,
      ),
  )
  assert.match(opened, /^refused/, 'a browser device opened a loopback address')
  const fetched = await call(
    `${g.id}.evalBrowserScript(<fetch ${hubURL}>)`,
    async () =>
      (
        await g.evalBrowserScript({
          script: `try { await fetch('${hubURL}', {mode: 'no-cors'}); return 'reached' } catch (e) { return 'refused' }`,
        })
      ).data as string,
  )
  assert.equal(
    fetched,
    'refused',
    'a page in a browser device reached the hub on loopback',
  )
  // The test switch names the page's port only: another port on the same
  // address is refused, by openLink with the guard's message and from the
  // page, while the page's own port stays reachable from it.
  const openedOther = await call(
    `${g.id}.openLink('${otherURL}')`,
    async () =>
      await g.openLink(otherURL).then(
        () => 'opened',
        (e: unknown) => `refused: ${String(e)}`,
      ),
  )
  assert.match(
    openedOther,
    /^refused: .*reaches nothing on its own host/,
    "a browser device opened another port on the hub's host",
  )
  const fetchScript = (u: string): string =>
    `try { await fetch('${u}', {mode: 'no-cors', cache: 'no-store'}); return 'reached' } catch (e) { return 'refused' }`
  const fetchedOther = await call(
    `${g.id}.evalBrowserScript(<fetch ${otherURL}>)`,
    async () =>
      (await g.evalBrowserScript({ script: fetchScript(otherURL) }))
        .data as string,
  )
  assert.equal(
    fetchedOther,
    'refused',
    "a page in a browser device reached another port on the hub's host",
  )
  const fetchedPage = await call(
    `${g.id}.evalBrowserScript(<fetch ${pageURL}>)`,
    async () =>
      (await g.evalBrowserScript({ script: fetchScript(pageURL) }))
        .data as string,
  )
  assert.equal(
    fetchedPage,
    'reached',
    "the page's own port, which the test switch allows, was refused",
  )
  await call(`${g.id}.release()`, async () => await g.release())
  delete held.generic
  let left: string[] = []
  for (let i = 0; i < 20; i++) {
    left = await readdir(root).catch(() => [] as string[])
    if (left.length === 0) break
    await sleep(250)
  }
  await entries(root)
  assert.deepEqual(left, [], 'a profile is left after every lease on B ended')
})

scenario('B5', async () => {
  // A browser on B, streamed through A for 8 s while the page scrolls.
  show(`lease({select: {platform: 'web'}})`)
  const m = await md.lease({ select: { platform: 'web' } })
  held.stream = m
  console.log(`  got ${m.id}`)
  assert.match(m.id, /@b$/, 'the stream is of a browser on B')
  await call(`${m.id}.openLink('${pageURL}')`, async () => {
    await m.openLink(pageURL)
  })
  const viewport = await call(
    `${m.id}.evalBrowserScript(<viewport size>)`,
    async () =>
      (
        await m.evalBrowserScript({
          script: 'return innerWidth + "x" + innerHeight',
        })
      ).data as string,
  )
  const [vw, vh] = viewport.split('x').map(Number)
  const file = path.join(scratch, 'b5-stream.mp4')
  const abort = new AbortController()
  show(`${m.id}.stream({fps: 15}) for 8 s, two scrolls, to ${file}`)
  const video = await m.stream({ fps: 15, signal: abort.signal })
  console.log(
    `  fps ${video.fps}, audio ${video.audio}, codecs ${video.codecs}`,
  )
  assert.equal(video.fps, 15)
  assert.equal(video.audio, false)
  const chunks: Uint8Array[] = []
  const reading = (async () => {
    const reader = video.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value)
      }
    } catch (error) {
      if (!abort.signal.aborted) throw error
    }
  })()
  await sleep(2000)
  await call(
    `${m.id}.command('scroll')`,
    async () => (await m.command('scroll')).step,
  )
  await sleep(2500)
  await call(
    `${m.id}.command('scroll')`,
    async () => (await m.command('scroll')).step,
  )
  await sleep(3500)
  abort.abort()
  await reading
  const body = Buffer.concat(chunks)
  await writeFile(file, body)
  console.log(`  ${body.length} bytes`)
  const args = [
    '-v',
    'error',
    '-count_frames',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=codec_name,width,height,nb_read_frames',
    '-of',
    'json',
    file,
  ]
  show(`ffprobe ${args.join(' ')}`)
  const probe = (await run('ffprobe', args)).stdout
  console.log(probe.trim())
  const stream = (
    JSON.parse(probe) as {
      streams: Array<{
        codec_name: string
        width: number
        height: number
        nb_read_frames: string
      }>
    }
  ).streams[0]
  assert.equal(stream?.codec_name, 'h264', 'the stream is not H.264')
  assert.equal(
    stream.width,
    vw & ~1,
    "the stream's width is not the viewport's",
  )
  assert.equal(
    stream.height,
    vh & ~1,
    "the stream's height is not the viewport's",
  )
  assert.ok(
    Number(stream.nb_read_frames) >= 10,
    `only ${stream.nb_read_frames} frames`,
  )
  await call(`${m.id}.release()`, async () => await m.release())
  delete held.stream
})

scenario('B6', async () => {
  // What a page sees of the emulated settings.
  const read = `const o = Intl.DateTimeFormat().resolvedOptions()
const on = (q) => matchMedia(q).matches
const box = document.createElement('div')
box.style.cssText = 'position:fixed;padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom)'
document.body.append(box)
const insets = getComputedStyle(box).padding
box.remove()
return JSON.stringify({ zone: o.timeZone, locale: o.locale, languages: navigator.languages.join(), motion: on('(prefers-reduced-motion: reduce)'), contrast: on('(prefers-contrast: more)'), dark: on('(prefers-color-scheme: dark)'), forced: on('(forced-colors: active)'), print: on('print'), coarse: on('(pointer: coarse)'), points: navigator.maxTouchPoints, insets })`
  const everyKey = {
    timezone: 'America/New_York',
    locale: 'en-GB',
    mediaFeatures: {
      'prefers-reduced-motion': 'reduce',
      'prefers-contrast': 'more',
      'prefers-color-scheme': 'dark',
      'forced-colors': 'active',
    },
    media: 'print',
    touch: { enabled: true, maxTouchPoints: 5 },
    safeAreaInsets: { top: 59, bottom: 34, left: 0, right: 0 },
  }
  const emulated = {
    zone: 'America/New_York',
    locale: 'en-GB',
    languages: 'en-GB,en',
    motion: true,
    contrast: true,
    dark: true,
    forced: true,
    print: true,
    coarse: true,
    points: 5,
    insets: '59px 0px 34px',
  }
  const nothing = { mediaFeatures: {} }
  const reading = async (): Promise<unknown> =>
    await call(`${held.emulation.id}.evalBrowserScript(<the page>)`, async () =>
      JSON.parse(
        (await held.emulation.evalBrowserScript({ script: read }))
          .data as string,
      ),
    )
  const step = async (name: string, params?: unknown): Promise<unknown> =>
    await call(
      `${held.emulation.id}.${name}(${params === undefined ? '' : JSON.stringify(params)})`,
      async () => (await held.emulation[name](params)).data,
    )
  const lease = async (device?: string): Promise<string> => {
    const what =
      device === undefined ? { select: { platform: 'web' } } : { device }
    show(`lease(${JSON.stringify(what)})`)
    held.emulation = await md.lease(what)
    console.log(`  got ${held.emulation.id}`)
    await step('openLink', pageURL)
    return held.emulation.id as string
  }

  // Run alone, B6 comes before the hubs' probes have listed the browsers.
  await browsersListed()
  const id = await lease()
  assert.match(id, /@b$/, 'the browser is on B')
  const first = await reading()
  assert.deepEqual(await step('setDeviceEmulation', everyKey), everyKey)
  assert.deepEqual(await reading(), emulated)
  await step('openTab', { url: pageURL })
  assert.deepEqual(await reading(), emulated, 'the new tab')
  assert.deepEqual(await step('resetDeviceEmulation'), nothing)
  assert.deepEqual(await reading(), first, 'after the reset')
  await step('setDeviceEmulation', everyKey)
  await call(`${id}.release()`, async () => await held.emulation.release())

  assert.equal(await lease(id), id)
  assert.deepEqual(await step('getDeviceEmulation'), nothing)
  assert.deepEqual(await reading(), first, 'the next lease')
  await call(`${id}.release()`, async () => await held.emulation.release())
  delete held.emulation
})

/** Waits until the hubs list browser id: a scenario run alone comes before their probes end. */
async function listed(id: string): Promise<void> {
  for (let i = 0; i < 120; i++) {
    const list: Array<{ id: string }> = await md.devices({ platform: 'web' })
    if (list.some((d) => d.id === id)) break
    await sleep(1000)
  }
}

/** Leases browser id on hub B, once the hubs list it, and opens the network page. */
/* eslint-disable @typescript-eslint/no-explicit-any */
async function leaseNetwork(id: string): Promise<any> {
  await listed(id)
  show(`lease({ device: '${id}' })`)
  const m = await md.lease({ device: id })
  held[id] = m
  await call(`${id}.openLink(<the network page>)`, async () => {
    await m.openLink(`${pageURL}network`)
  })
  return m
}

/** Every file under dir. */
async function filesUnder(dir: string): Promise<string[]> {
  const found = await readdir(dir, { recursive: true, withFileTypes: true })
  return found
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
}

scenario('B7', async () => {
  const id = 'browser-generic-1@b'
  const m = await leaseNetwork(id)
  const data = async (name: string, params: unknown): Promise<any> =>
    await call(
      `${id}.${name}(${JSON.stringify(params)})`,
      async () => (await m[name](params)).data,
    )
  let mark = (await data('getNetworkLog', { entries: false })).nextSeq
  await call(`${id}.tapOn('Send')`, async () => {
    await m.tapOn('Send')
  })
  await sleep(1000)
  const { entries: sent } = await data('getNetworkLog', {
    since: mark,
    url: '*/api/items',
  })
  assert.equal(sent.length, 2)
  const [request, response] = sent
  assert.equal(request.method, 'POST')
  assert.equal(response.status, 201)
  const header = (e: any, name: string): string | undefined =>
    Object.entries(e.headers as Record<string, string>).find(
      ([k]) => k.toLowerCase() === name,
    )?.[1]
  assert.equal(header(request, 'cookie'), `session=${secrets.cookie}`)
  assert.equal(header(request, 'authorization'), `Bearer ${secrets.bearer}`)
  assert.equal(request.postData, secrets.body)
  assert.equal(header(response, 'device'), 'browser-generic-1')

  mark = (await data('getNetworkLog', { entries: false })).nextSeq
  await call(`${id}.tapOn('Retry')`, async () => {
    await m.tapOn('Retry')
  })
  const wait = { since: mark, url: '*/api/flaky' }
  const broke = await data('waitForResponse', { ...wait, outcome: 'failed' })
  assert.ok(broke.failed.errorText.startsWith('net::ERR_'))
  // The broken answer had a status too, and is passed over for the retry's.
  const { response: retried } = await data('waitForResponse', wait)
  assert.equal(retried.status, 200)
  assert.notEqual(retried.requestId, broke.failed.requestId)

  await call(`${id}.release()`, async () => await m.release())
  delete held[id]
  show("grep the credentials in the hubs' homes and output")
  const files = [
    ...(await filesUnder(homeA)),
    ...(await filesUnder(homeB)),
    path.join(scratch, 'hub-a.log'),
    path.join(scratch, 'hub-b.log'),
  ]
  for (const file of files) {
    const text = await readFile(file).catch(() => Buffer.alloc(0))
    for (const [name, secret] of Object.entries(secrets))
      assert.ok(!text.includes(secret), `${file} holds the ${name}`)
  }
  console.log(`  none in ${files.length} files`)
})

scenario('B8', async () => {
  const ids = ['browser-generic-1@b', 'browser-generic-2@b']
  const members = []
  for (const id of ids) {
    const m = await leaseNetwork(id)
    await call(
      `${id}.evalBrowserScript('return join()')`,
      async () => (await m.evalBrowserScript('return join()')).data,
    )
    members.push(m)
  }
  const text = (i: number): string => `hello from browser ${i + 1}`
  for (const [i, m] of members.entries()) {
    const script = `room.send('${text(i)}')`
    await call(`${ids[i]}.evalBrowserScript("${script}")`, async () => {
      await m.evalBrowserScript(script)
    })
  }
  await sleep(1000)
  for (const [i, m] of members.entries()) {
    const { entries: log } = await call(
      `${ids[i]}.getNetworkLog({ types: ['webSocket'] })`,
      async () => (await m.getNetworkLog({ types: ['webSocket'] })).data,
    )
    const frames = (event: string): string[] =>
      log
        .filter((e: { event: string }) => e.event === event)
        .map((e: { payload: string }) => e.payload)
    assert.deepEqual(frames('frameSent'), [text(i)])
    assert.deepEqual(frames('frameReceived'), [text(1 - i)])
  }
  for (const [i, m] of members.entries()) {
    await call(`${ids[i]}.release()`, async () => await m.release())
    delete held[ids[i]]
  }
})

scenario('B9', async () => {
  const id = 'browser-generic-1@b'
  const m = await leaseNetwork(id)
  const script = async (code: string): Promise<void> => {
    await call(
      `${id}.evalBrowserScript("${code}")`,
      async () => (await m.evalBrowserScript(code)).data,
    )
  }
  await script('return join()')
  await script("fetch('/slow')")
  const idle = await call(
    `${id}.waitForNetworkIdle()`,
    async () => (await m.waitForNetworkIdle()).data,
  )
  assert.equal(idle.inflight, 0)
  const { response } = (await m.waitForResponse({ url: '*/slow', since: 1 }))
    .data
  assert.equal(response.finished, true)
  assert.ok(response.seq < idle.nextSeq, 'it answered after the slow request')

  await script("fetch('/slow/never?token=hidden')")
  show(`${id}.waitForNetworkIdle({ timeout: 3000 })`)
  const failure: Error = await m.waitForNetworkIdle({ timeout: 3000 }).then(
    () => assert.fail('it answered with a request running'),
    (err: Error) => err,
  )
  console.log(redact(`  rejected: ${failure.message}`))
  assert.match(failure.message, /1 request: GET \S+\/slow\/never/)
  assert.ok(!failure.message.includes('hidden'), 'the query is left out')
  await call(
    `${id}.waitForNetworkIdle({ ignore: ['*/slow/never*'] })`,
    async () =>
      (await m.waitForNetworkIdle({ ignore: ['*/slow/never*'] })).data,
  )
  await call(`${id}.release()`, async () => await m.release())
  delete held[id]
})

scenario('B10', async () => {
  // Run alone, B10 comes before the hubs' probes have listed the browsers.
  for (let i = 0; i < 120; i++) {
    const list: Array<{ id: string }> = await md.devices({ platform: 'web' })
    if (Object.keys(want).every((w) => list.some((d) => d.id === w))) break
    await sleep(1000)
  }
  show('lease({"select":{"platform":"web"}})')
  held.viewport = await md.lease({ select: { platform: 'web' } })
  const m = held.viewport
  console.log(`  got ${m.id}`)
  assert.match(m.id, /@b$/, 'the browser is on B')
  await m.openLink(pageURL)
  const read = async (script: string): Promise<unknown> =>
    await call(`${m.id}.evalBrowserScript(${script})`, async () => {
      return (await m.evalBrowserScript({ script })).data
    })
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ]) {
    await call(`${m.id}.setViewport(${JSON.stringify(viewport)})`, async () => {
      await m.setViewport(viewport)
    })
    assert.equal(Number(await read('return innerWidth')), viewport.width)
  }
  await read(
    "addEventListener('click', (e) => (window.tapped = e.clientX + ',' + e.clientY)); return 'listening'",
  )
  await call(`${m.id}.tapOnPoint(1171, 100)`, async () => {
    await m.tapOnPoint({ point: '1171, 100' })
  })
  assert.equal(await read('return window.tapped'), '1171,100')
  await read("document.body.replaceChildren(); return 'one screen high'")
  const png = await call(`${m.id}.screenshot()`, async () => {
    const data = Buffer.from(await m.screenshot())
    return `${data.readUInt32BE(16)}x${data.readUInt32BE(20)}`
  })
  assert.equal(png, '1440x900')
  await call(`${m.id}.release()`, async () => await m.release())
  delete held.viewport
  await callFails(
    `lease({device: '${m.id}', attach: {extra: {browserArgs: ['--mute-audio']}}})`,
    async () => {
      await md.lease({
        device: m.id,
        attach: { extra: { browserArgs: ['--mute-audio'] } },
      })
    },
    'FORBIDDEN',
  )
})

scenario('B11', async () => {
  // Run alone, B11 comes before the hubs' probes have listed the browsers.
  await browsersListed()
  const step = async (name: string, params?: unknown): Promise<unknown> =>
    await call(
      `${held.frame.id}.${name}(${params === undefined ? '' : JSON.stringify(params)})`,
      async () => (await held.frame[name](params)).data,
    )
  const lease = async (what: unknown): Promise<string> => {
    show(`lease(${JSON.stringify(what)})`)
    held.frame = await md.lease(what)
    console.log(`  got ${held.frame.id}`)
    await step('openLink', `${pageURL}embedding`)
    return held.frame.id as string
  }
  const title = async (): Promise<unknown> =>
    await step('evalBrowserScript', { script: 'return document.title' })

  const id = await lease({ select: { platform: 'web' } })
  assert.match(id, /@b$/, 'the browser is on B')
  await step('switchFrame', { url: embedURL })
  await step('assertVisible', 'Balance in the embed: 42')
  await step('assertNotVisible', 'Balance on the page: 7')
  await step('tapOn', 'Press me')
  assert.equal(
    await step('evalBrowserScript', {
      script: "return document.getElementById('press').textContent",
    }),
    'Pressed',
  )
  await step('inputText', { text: 'Zürich', id: 'city' })
  assert.equal(await title(), 'City Zürich')
  await step('switchFrame', { top: true })
  assert.equal(await title(), 'Embedding page')
  await step('switchFrame', { url: embedURL })
  await call(`${id}.release()`, async () => await held.frame.release())

  assert.equal(await lease({ device: id }), id)
  assert.equal(await title(), 'Embedding page', 'the next lease')
  await call(`${id}.release()`, async () => await held.frame.release())
  delete held.frame
})

// The page is on plain http at this machine's address, where Chrome leaves
// navigator.mediaDevices out: the script defines it.
const fakeMic = `const audio = new AudioContext()
const tone = audio.createOscillator()
const out = audio.createMediaStreamDestination()
tone.connect(out)
tone.start()
const [track] = out.stream.getAudioTracks()
Object.defineProperty(track, 'label', { value: 'fake microphone' })
Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: async () => out.stream } })
`

scenario('B12', async () => {
  const id = 'browser-generic-1@b'
  const url = `${pageURL}init`
  await listed(id)
  for (const [name, text] of [
    ['fakeMic.js', fakeMic],
    ['second.js', "window.__marker = 'from a file'\n"],
  ]) {
    await writeFile(path.join(scratch, name), text)
    show(`cat ${name}`)
    console.log(text.trimEnd())
  }
  const lease = async (attach: Record<string, unknown>): Promise<any> => {
    show(`lease(${JSON.stringify({ device: id, attach })})`)
    held.init = await md.lease({ device: id, attach })
    return held.init
  }
  /** What the current page is, and what its first script saw. */
  const saw = async (
    m: any,
    query: string,
    marker: string,
    microphone: string,
  ): Promise<void> => {
    const data = await call(
      `${id}.evalBrowserScript(<the page's address, and what its first script saw>)`,
      async () =>
        JSON.parse(
          (
            await m.evalBrowserScript(
              'return JSON.stringify({ url: location.href, ...(await window.seen) })',
            )
          ).data,
        ),
    )
    assert.deepEqual(data, { url: `${url}${query}`, marker, microphone })
  }

  const m = await lease({
    appId: url,
    extra: {
      initScripts: [
        { name: 'marker', source: "window.__marker = 'from the attach'" },
        { name: 'mic', file: 'fakeMic.js' }, // in the working directory
      ],
    },
  })
  await saw(m, '', 'from the attach', 'fake microphone')
  await call(`${id}.openLink(${url}?next)`, async () => {
    await m.openLink(`${url}?next`)
  })
  await saw(m, '?next', 'from the attach', 'fake microphone')
  await call(`${id}.tapOn('Open a tab')`, async () => {
    await m.tapOn('Open a tab')
  })
  await call(`${id}.switchTab({ url: '?tab' })`, async () => {
    await m.switchTab({ url: '?tab' })
  })
  await saw(m, '?tab', 'from the attach', 'fake microphone')

  const second = { name: 'marker', file: 'second.js' }
  await call(
    `${id}.addInitScript(${JSON.stringify(second)})`,
    async () => (await m.addInitScript(second)).message,
  )
  await saw(m, '?tab', 'from the attach', 'fake microphone')
  await call(`${id}.openLink(${url}?added)`, async () => {
    await m.openLink(`${url}?added`)
  })
  await saw(m, '?added', 'from a file', 'fake microphone')

  // Sent as they are, without the client: the hub itself refuses them.
  const file = path.join(scratch, 'fakeMic.js')
  for (const [attach, field] of [
    [{ extra: { initScripts: [{ file }] } }, 'extra.initScripts[0].file'],
    [{ flowDir: scratch }, 'flowDir'],
  ] as const) {
    const body = JSON.stringify({ platform: 'web', appId: url, ...attach })
    show(
      `curl -X POST -H 'Authorization: Bearer <token>' -H 'X-Maestro-Lease: <lease>' http://127.0.0.1:${portA}/v1/devices/${id}/attach -d '${body}'`,
    )
    const res = await fetch(
      `http://127.0.0.1:${portA}/v1/devices/${id}/attach`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'X-Maestro-Lease': m.lease.id,
        },
        body,
      },
    )
    const { error } = (await res.json()) as {
      error?: { code: string; message: string; details?: { field?: string } }
    }
    console.log(redact(`  HTTP ${res.status} ${JSON.stringify(error)}`))
    assert.deepEqual([error?.code, error?.details?.field], ['FORBIDDEN', field])
  }
  await call(`${id}.release()`, async () => await m.release())
  delete held.init

  const flowDir = { appId: url, flowDir: scratch }
  await callFails(
    `lease(${JSON.stringify({ device: id, attach: flowDir })})`,
    async () => await md.lease({ device: id, attach: flowDir }),
    'FORBIDDEN',
  )
  const { lease: left } = await call(`devices({platform: 'web'})`, async () => {
    const list = await md.devices({ platform: 'web' })
    const { state, available, lease } = list.find((d: any) => d.id === id)
    return { id, state, available, lease }
  })
  assert.equal(left, undefined, 'the browser has no lease')

  const next = await lease({ appId: url })
  await saw(next, '', 'undefined', 'none')
  await call(`${id}.release()`, async () => await next.release())
  delete held.init
})

// --- main --------------------------------------------------------------------

async function main(): Promise<void> {
  await rm(scratch, { recursive: true, force: true })
  await mkdir(scratch, { recursive: true, mode: 0o700 })
  await mkdir(clientHome, { recursive: true, mode: 0o700 })
  process.chdir(scratch)
  process.env.MAESTRO_D_HOME = clientHome
  token = randomBytes(24).toString('hex')
  await writeFile(path.join(scratch, 'token'), `${token}\n`, { mode: 0o600 })
  await writeFile(
    path.join(scratch, 'peer'),
    `${randomBytes(24).toString('hex')}\n`,
    { mode: 0o600 },
  )
  say(`scratch ${scratch}; hubs on ${portA} (a) and ${portB} (b)`)
  client = (await import(
    pathToFileURL(path.join(clientRoot, 'dist', 'esm', 'index.js')).href
  )) as Client
  await servePage()
  let failures = 0
  try {
    await startHub('a', homeA, portA, { hevc: 1 })
    await startHub('b', homeB, portB, { generic: 2, gpu: 1 }, portA)
    md = await client.MaestroD.connect({
      hub: `http://127.0.0.1:${portA}`,
      token,
    })
    for (const [id, body] of scenarios) {
      if (only && !only.has(id)) continue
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
    }
  } catch (error) {
    failures++
    say(`FAIL setup: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    for (const d of Object.values(held))
      await d.release().catch(() => undefined)
    await md?.close().catch(() => undefined)
    await stopHubs()
    page?.close()
    page?.closeAllConnections()
    other?.close()
    embed?.close()
  }
  say(
    failures === 0 ? 'all scenarios passed' : `${failures} scenario(s) failed`,
  )
  process.exit(failures === 0 ? 0 : 1)
}

await main()
