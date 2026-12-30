// Browser init scripts end to end: extra.initScripts at attach, and
// addInitScript and removeInitScript while the session runs, on a headless
// browser, through this repository's JavaScript client (npm/mason), REST, the
// CLI and a flow, on a daemon of the script's own.
//
// The script stands alone, as the other scripts here do: Node strips its
// types (Node 22.18 or later runs a .ts file as is). Build the binaries and
// the client first:
//
//   make engine-build && (cd npm/mason && npm install && npm run build)
//   cd engine && MASON_CLI_BIN=$PWD/../dist/engine/bin/mason \
//     [MASON_E2E_SCRATCH=<scratch directory, default $TMPDIR/mason-init-scripts-e2e>] \
//     [MASON_E2E_HTTP_PORT=<a free port, default 7524>] \
//     node e2e/initScripts.e2e.ts [--only I1,I2,…]
//
// The page the script serves has a first inline script that records what it
// sees: window.__marker and, on ?mic, the track getUserMedia gives it. It has
// a link and a button that each open a tab, and an iframe on another site,
// which reports what its own first script saw.
//
// I1 attaches with a script that sets the marker and the page as the start
// URL. The page's first script saw it there, after openLink, after a reload,
// in an openTab tab, and in the tabs the link and the button open. The
// link's tab is requested within 2 s of the click.
// I2 attaches with a file that replaces getUserMedia with an oscillator's
// stream. The page's own call, on first load, gets that stream.
// I3 uploads a script as a blob and attaches with its ref over REST, then
// checks the refusals, each with its details.field.
// I4 adds, replaces and removes scripts of a running session: the open
// document stays, the next one follows. A script's ${1 + 1} is the browser's.
// I5 adds a script from a file with the CLI, REST and a flow, and once more
// for all frames, which the iframe sees.
// I6 checks the steps' refusals, and that the mock device has neither step.
//
// Every action is printed as a `$ ` line followed by what it returned, so
// the output is the scenario's log; the page's address is printed as
// <host>. The script exits 1 at the end when any scenario failed.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import './cloneRoot.mjs'

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
)
const DAEMON = 'initScripts'
const device = 'web-1'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : undefined
}
const masonBin = process.env.MASON_CLI_BIN ?? ''
if (masonBin === '') throw new Error('MASON_CLI_BIN is required')
const scratch =
  process.env.MASON_E2E_SCRATCH ?? path.join(tmpdir(), 'mason-init-scripts-e2e')
const restAddress = `127.0.0.1:${process.env.MASON_E2E_HTTP_PORT ?? '7524'}`
const only = arg('only')
  ?.split(',')
  .map((s) => s.trim())

const started = Date.now()
const token = randomBytes(24).toString('hex')
let port = 0
/** Hides the page's port and the token, and shortens a large script. */
function redact(line: string): string {
  if (line.length > 10_000)
    line = `${line.slice(0, 200)}… (${line.length} characters)`
  return line
    .split(`127.0.0.1:${port}`)
    .join('<host>')
    .split(token)
    .join('<token>')
}
function say(line: string): void {
  const at = ((Date.now() - started) / 1000).toFixed(1).padStart(6)
  console.log(redact(`+${at}s ${line}`))
}
function show(cmd: string): void {
  console.log(redact(`$ ${cmd}`))
}
function print(value: unknown): void {
  console.log(redact(JSON.stringify(value)))
}

// --- the page ----------------------------------------------------------------

let server: Server
let pageURL = ''
/** When each address was last requested, by its path and query. */
const requested = new Map<string, number>()

const pageHTML = (): string => `<!doctype html>
<html><head><meta charset="utf-8"><title>Init scripts</title>
<script>
window.__seen = String(window.__marker)
addEventListener('message', (event) => { window.__frame = event.data })
if (location.search === '?mic') navigator.mediaDevices.getUserMedia({ audio: true }).then(
  (stream) => { window.__track = stream.getAudioTracks()[0].label },
  (error) => { window.__track = 'refused: ' + error.name })
</script></head>
<body><h1>Init scripts</h1>
<p><a href="/?link" target="_blank">Open by link</a></p>
<p><button onclick="window.open('/?popup')">Open by script</button></p>
<iframe src="http://localhost:${port}/frame"></iframe>
</body></html>`

async function servePage(): Promise<void> {
  server = createServer((req, res) => {
    requested.set(req.url ?? '', Date.now())
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(
      req.url === '/frame'
        ? "<!doctype html><script>parent.postMessage(String(window.__marker), '*')</script>"
        : pageHTML(),
    )
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const addr = server.address()
  port = typeof addr === 'object' && addr ? addr.port : 0
  pageURL = `http://127.0.0.1:${port}/`
}

// --- the client --------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
let mason: any
let dev: any
/* eslint-enable @typescript-eslint/no-explicit-any */

async function attach(options: Record<string, unknown>): Promise<void> {
  const opts = { device, platform: 'web', ...options }
  show(`mason.attach(${JSON.stringify(opts)})`)
  dev = await mason.attach(opts)
}

/** Runs one command through the client, prints it and returns its data. */
async function step(name: string, params?: unknown): Promise<unknown> {
  show(`dev.${name}(${params === undefined ? '' : JSON.stringify(params)})`)
  const { data } = await dev[name](params)
  if (data !== undefined) print(data)
  return data
}

/** What the current tab's page is, and what its first script saw. */
async function seen(label: string, url: string, marker: string): Promise<void> {
  console.log(`# ${label}`)
  const data = await step('evalBrowserScript', {
    script: 'return location.href + " saw " + window.__seen',
  })
  assert.equal(data, `${url} saw ${marker}`, label)
}

/** What the iframe's first script saw in the current tab's page. */
async function frameSaw(marker: string): Promise<void> {
  const data = await step('evalBrowserScript', {
    script: `for (let i = 0; i < 100 && window.__frame === undefined; i++)
  await new Promise((resolve) => setTimeout(resolve, 50))
return "the iframe saw " + window.__frame`,
  })
  assert.equal(data, `the iframe saw ${marker}`)
}

/** Runs one step that fails with code, its message matching message. */
async function fails(
  name: string,
  params: unknown,
  code: string,
  message: RegExp,
): Promise<void> {
  show(`dev.${name}(${JSON.stringify(params)})`)
  const error = await dev[name](params).then(
    () => undefined,
    (e: { code?: string; message: string }) => e,
  )
  print({ code: error?.code, message: error?.message })
  assert.equal(error?.code, code)
  assert.match(error?.message ?? '', message)
}

/** Runs one command of the mason CLI on the browser. */
async function cli(...args: string[]): Promise<void> {
  const argv = ['device', device, ...args]
  show(`mason ${argv.join(' ')}`)
  const { stdout, stderr } = await promisify(execFile)(masonBin, argv, {
    cwd: scratch,
    env: { ...process.env, MASON_DAEMON: DAEMON },
  })
  console.log(redact(`${stdout}${stderr}`.trimEnd()))
}

type Answer = {
  ok?: boolean
  error?: { code: string; message: string; details?: { field?: string } }
}

/** Sends one REST request, prints it and its answer. */
async function rest(
  method: string,
  route: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const url = `http://${restAddress}/v1/devices/${route}`
  const data = Buffer.isBuffer(body) ? body : JSON.stringify(body)
  show(
    `curl -X ${method} -H 'Authorization: Bearer <token>' ${url} -d '${data.toString()}'`,
  )
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: data,
  })
  const answer = (await res.json()) as Answer
  console.log(`  HTTP ${res.status}`)
  if (answer.error !== undefined) print(answer.error)
  return answer
}

/** Attaches over REST with scripts that are refused, naming field. */
async function refused(
  id: string,
  platform: string,
  initScripts: unknown[],
  field: string,
): Promise<void> {
  const { error } = await rest('POST', `${id}/attach`, {
    platform,
    extra: { initScripts },
  })
  assert.deepEqual([error?.code, error?.details?.field], ['USAGE', field])
}

// --- the scenarios -----------------------------------------------------------

const marker = { name: 'marker', source: 'window.__marker = 1' }

const fakeMic = `// A microphone that plays a tone.
const audio = new AudioContext()
const tone = audio.createOscillator()
const out = audio.createMediaStreamDestination()
tone.connect(out)
tone.start()
const [track] = out.stream.getAudioTracks()
Object.defineProperty(track, 'label', { value: 'fake microphone' })
navigator.mediaDevices.getUserMedia = async () => out.stream
`

const scenarios: Record<string, () => Promise<void>> = {
  I1: async () => {
    await attach({ appId: pageURL, extra: { initScripts: [marker] } })
    await seen('the start URL', pageURL, '1')
    await step('openLink', `${pageURL}?next`)
    await seen('after openLink', `${pageURL}?next`, '1')
    requested.clear()
    await step('evalBrowserScript', { script: 'location.reload()' })
    for (let i = 0; i < 100 && !requested.has('/frame'); i++)
      await new Promise((resolve) => setTimeout(resolve, 50))
    assert.ok(requested.has('/?next'), 'the page was not loaded again')
    await seen('after a reload', `${pageURL}?next`, '1')

    await step('openTab', { url: `${pageURL}?tab`, tabLabel: 'second' })
    await seen('in an openTab tab', `${pageURL}?tab`, '1')

    for (const [text, query] of [
      ['Open by link', '?link'],
      ['Open by script', '?popup'],
    ] as const) {
      const clicked = Date.now()
      await step('tapOn', text)
      for (let i = 0; i < 400 && !requested.has(`/${query}`); i++)
        await new Promise((resolve) => setTimeout(resolve, 50))
      const took = (requested.get(`/${query}`) ?? Infinity) - clicked
      console.log(`the new tab's page was requested ${took} ms after the click`)
      assert.ok(took < 2000, `${query} took ${took} ms`)
      await step('switchTab', { url: query })
      await seen(`in the tab of "${text}"`, `${pageURL}${query}`, '1')
      // The tab the page opened stays in front until it is closed.
      await step('closeTab')
      await step('switchTab', { tabLabel: 'second' })
    }
  },

  I2: async () => {
    const file = path.join(scratch, 'fakeMic.js')
    await writeFile(file, fakeMic)
    await attach({
      appId: `${pageURL}?mic`,
      flowDir: scratch,
      extra: { initScripts: [{ name: 'mic', file: 'fakeMic.js' }] },
    })
    const track = await step('evalBrowserScript', {
      script: `for (let i = 0; i < 100 && window.__track === undefined; i++)
  await new Promise((resolve) => setTimeout(resolve, 50))
return window.__track`,
    })
    assert.equal(track, 'fake microphone')
  },

  I3: async () => {
    const script = Buffer.from(marker.source)
    const hash = createHash('sha256').update(script).digest('hex')
    const put = await rest('PUT', `${device}/blobs/${hash}`, script, {
      'Content-Type': 'application/octet-stream',
      'Content-Range': `bytes 0-${script.length - 1}/${script.length}`,
    })
    assert.equal(put.ok, true)
    const file = `blob:sha256:${hash}/marker.js`
    const attached = await rest('POST', `${device}/attach`, {
      platform: 'web',
      appId: pageURL,
      extra: { initScripts: [{ name: 'marker', file }] },
    })
    assert.equal(attached.ok, true)
    dev = await mason.attach({ device })
    await seen('the start URL', pageURL, '1')
    await dev.detach()

    const at = 'extra.initScripts'
    await refused(device, 'web', [marker, marker], `${at}[1].name`)
    await refused(device, 'web', [{ name: 'marker' }], `${at}[0]`)
    const large = { source: ';'.repeat((4 << 20) + 1) }
    await refused(device, 'web', [large], `${at}[0].source`)
    await refused('mock-1', 'mock', [marker], at)
  },

  I4: async () => {
    const given = { name: 'given', source: "window.__marker = 'given'" }
    await attach({ appId: pageURL, extra: { initScripts: [given] } })
    await seen('the start URL', pageURL, 'given')
    const open = async (query: string, label: string, marker: string) => {
      await step('openLink', `${pageURL}?${query}`)
      await seen(label, `${pageURL}?${query}`, marker)
    }

    const script = "window.__marker = 'added'"
    await step('addInitScript', { name: 'marker', script })
    const now = await step('evalBrowserScript', {
      script: 'return window.__marker',
    })
    assert.equal(now, 'given', 'the open document changed')
    await open('added', 'the next document', 'added')

    await step('defineVariables', { '1 + 1': 'a session variable' })
    const template = 'window.__marker = `v${1 + 1}`'
    await step('addInitScript', { name: 'marker', script: template })
    await open('replaced', 'the script replaced', 'v2')

    await step('removeInitScript', 'marker')
    await open('removed', 'the script removed', 'given')
    await step('removeInitScript', 'given')
    await open('none', "the attach's script removed", 'undefined')
  },

  I5: async () => {
    await writeFile(
      path.join(scratch, 'fromFile.js'),
      "window.__marker = 'from the file'\n",
    )
    const flow = path.join(scratch, 'addInitScript.yaml')
    await writeFile(
      flow,
      `appId: ${pageURL}
---
- addInitScript: {name: marker, file: fromFile.js}
`,
    )
    const file = path.join(scratch, 'fromFile.js')
    const ways: Record<string, () => Promise<void>> = {
      cli: () => cli('addInitScript', '--name', 'marker', '--file', file),
      rest: async () => {
        const route = `${device}/commands/addInitScript`
        const { ok } = await rest('POST', route, { name: 'marker', file })
        assert.equal(ok, true)
      },
      flow: async () => {
        show(`dev.flow({ file: '${flow}' })`)
        assert.equal((await dev.flow({ file: flow })).ok, true)
      },
    }
    await attach({ appId: pageURL })
    await seen('the start URL', pageURL, 'undefined')
    for (const [way, add] of Object.entries(ways)) {
      await add()
      await step('openLink', `${pageURL}?${way}`)
      await seen(`added by ${way}`, `${pageURL}?${way}`, 'from the file')
      await frameSaw('undefined')
      await step('removeInitScript', { name: 'marker' })
      await step('openLink', `${pageURL}?no-${way}`)
      await seen('removed', `${pageURL}?no-${way}`, 'undefined')
    }
    await step('addInitScript', { name: 'marker', file, allFrames: true })
    await step('openLink', `${pageURL}?frames`)
    await seen('with allFrames', `${pageURL}?frames`, 'from the file')
    await frameSaw('from the file')
  },

  I6: async () => {
    await attach({ appId: pageURL, extra: { initScripts: [marker] } })
    const name = 'other'
    await fails('addInitScript', { name }, 'USAGE', /needs a script or a file/)
    const both = { name, script: 'window.x = 1', file: 'x.js' }
    await fails('addInitScript', both, 'USAGE', /not both/)
    const unknown = /"?other"?.*marker/
    await fails('removeInitScript', name, 'COMMAND_FAILED', unknown)
    await dev.detach()

    await attach({ device: 'mock-1', platform: 'mock' })
    const script = 'window.x = 1'
    const only = /only the browser/
    await fails('addInitScript', { name, script }, 'UNSUPPORTED', only)
    await fails('removeInitScript', name, 'UNSUPPORTED', only)
  },
}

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
  let failures = 0
  try {
    show(`Mason.connect({ name: '${DAEMON}', http: '${restAddress}', token })`)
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
      await dev?.detach().catch(() => undefined)
      dev = undefined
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
