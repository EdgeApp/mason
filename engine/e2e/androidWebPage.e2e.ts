// Web pages on a physical Android phone, end to end: evalWebViewScript and
// runWebViewScript in Chrome's tab on screen and in an app's WebView, driven
// through this repository's JavaScript client (npm/maestro-d) and a hub.
//
// Like hubMesh.e2e.ts the script stands alone: Node strips its types (Node
// 22.18 or later runs a .ts file as is), or run it with `npx tsx`. Run it on
// the machine the phone is plugged into: it uses adb beside the hub, to open
// pages, to install the test app, and to let the phone reach the page it
// serves (adb reverse). Build the hub, the client and the test app first:
//
//   make install-home INSTALL_DIR=<dir> && (cd npm/maestro-d && npm ci && npm run build)
//   e2e/testdata/webViewApp/build.sh <output directory>
//
//   MAESTRO_D_HUB=<host:port> MAESTRO_D_TOKEN=<the hub's client token> \
//   MAESTRO_D_BIN=<dir>/bin/maestro-d MAESTRO_D_DEVICE=<adb serial>@<hub name> \
//   MAESTRO_D_WEBVIEW_APK=<output directory>/webViewApp.apk \
//   [MAESTRO_D_CLIENT_ROOT=<client package, default npm/maestro-d>] \
//     node e2e/androidWebPage.e2e.ts [--only W1,W3]
//
//   W1. In Chrome, `return document.title` gives the page's title, and a flow
//       file puts it in a variable and asserts on it.
//   W2. The result of each kind of value; a script that throws;
//       runWebViewScript with env.
//   W3. With three more tabs open and the second in front, the script runs in
//       the second, and Chrome has as many tabs afterwards as before.
//   W4. The test app with WebView debugging on, Chrome behind it: the app's
//       page. With it off: a failure at the timeout that names the app and
//       setWebContentsDebuggingEnabled.
//   W5. On the home screen, a failure at the step's timeout with the reason;
//       then a step whose page comes on screen 2 s after it starts.
//
// Chrome must be past its first-run screens on the phone.
//
// It leases the phone and releases it at the end. It closes the tabs it
// opened and removes the test app. Each check is printed with the command and
// its answer, never the hub's token, and the script exits 1 when one fails.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'

import './cloneRoot.mjs'

import type { MaestroD, MaestroDevice } from '../npm/maestro-d/dist/types/index.js'

interface Client {
  MaestroD: { connect: (options: { hub: string; token?: string }) => Promise<MaestroD> }
}

const run = promisify(execFile)
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const pageFile = path.join(repoRoot, 'e2e', 'testdata', 'webPage', 'index.html')
const chrome = 'com.android.chrome'
const testApp = 'app.edge.mason.webviewapp'

function required(key: string): string {
  const value = process.env[key]
  if (value == null || value === '') throw new Error(`${key} is required`)
  return value
}
function optional(key: string): string | undefined {
  const value = process.env[key]
  return value == null || value === '' ? undefined : value
}

const hub = required('MAESTRO_D_HUB')
const device = required('MAESTRO_D_DEVICE')
const token = optional('MAESTRO_D_TOKEN')
const clientRoot = path.resolve(optional('MAESTRO_D_CLIENT_ROOT') ?? path.join(repoRoot, 'npm', 'maestro-d'))
if (!device.includes('@')) throw new Error('MAESTRO_D_DEVICE must be qualified: <adb serial>@<hub>')
const serial = device.slice(0, device.lastIndexOf('@'))

const started = Date.now()
function say(line: string): void {
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  console.log(`+${seconds.padStart(6)}s ${line}`)
}
async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms))
}
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function adb(...args: string[]): Promise<string> {
  const { stdout } = await run('adb', ['-s', serial, ...args], { timeout: 60_000 })
  return stdout.trim()
}
/** Runs a shell command on the phone and prints it. */
async function shell(command: string): Promise<string> {
  say(`$ adb shell ${command}`)
  return await adb('shell', command)
}

/** Runs a step, prints it with its answer, and returns the answer's data. */
async function answer(line: string, call: () => Promise<{ data?: unknown }>): Promise<unknown> {
  say(`$ ${line}`)
  const t0 = Date.now()
  try {
    const { data } = await call()
    say(`  ${data === undefined ? 'ok' : JSON.stringify(data)} (${Date.now() - t0} ms)`)
    return data
  } catch (error) {
    say(`  failed after ${Date.now() - t0} ms: ${messageOf(error)}`)
    throw error
  }
}

/** What a scenario works with. */
interface Bench {
  dev: MaestroDevice
  /** The fixture page's address on the phone, with a name in its title. */
  page: (name: string) => string
  /** A directory for the run's own files. */
  dir: string
  /** The events the page posted. */
  events: unknown[]
}

async function evaluate(dev: MaestroDevice, script: string, timeout?: number): Promise<unknown> {
  const params = timeout == null ? { script } : { script, timeout }
  return await answer(`evalWebViewScript ${JSON.stringify(params)}`, async () => await dev.evalWebViewScript(params))
}

/** Expects a step to fail, and returns its message and how long it took. */
async function failure(call: () => Promise<unknown>): Promise<{ message: string; ms: number }> {
  const t0 = Date.now()
  try {
    await call()
  } catch (error) {
    return { message: messageOf(error), ms: Date.now() - t0 }
  }
  throw new assert.AssertionError({ message: 'the step passed; it should have failed' })
}

/** Chrome's own list of its tabs, read past the driver. */
interface Tab {
  id: string
  type: string
  title: string
  url: string
}
async function withChrome<T>(use: (get: (route: string) => Promise<string>) => Promise<T>): Promise<T> {
  const port = await adb('forward', 'tcp:0', 'localabstract:chrome_devtools_remote')
  try {
    return await use(async route => {
      const res = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(10_000) })
      assert.equal(res.status, 200, `${route}: ${res.status}`)
      return await res.text()
    })
  } finally {
    await adb('forward', '--remove', `tcp:${port}`)
  }
}
async function tabs(): Promise<Tab[]> {
  const list = await withChrome(async get => JSON.parse(await get('/json/list')) as Tab[])
  return list.filter(tab => tab.type === 'page')
}

/** Opens the fixture in a new tab of Chrome and waits until it has loaded. */
async function openInChrome(bench: Bench, name: string): Promise<string> {
  const url = bench.page(name)
  await answer(`openLink ${JSON.stringify({ link: url, appId: chrome })}`, async () =>
    await bench.dev.openLink({ link: url, appId: chrome }))
  const deadline = Date.now() + 20_000
  const loaded = (tab: Tab): boolean => tab.url === url && tab.title === `Mason web page: ${name}`
  // Chrome has no DevTools socket until it has started.
  while (!(await tabs().catch(() => [])).some(loaded)) {
    if (Date.now() > deadline) {
      const front = await adb('shell', 'dumpsys activity activities | grep topResumedActivity')
      throw new Error(`Chrome did not open ${url}; in front is ${front}`)
    }
    await sleep(500)
  }
  return url
}

async function removeTestApp(): Promise<void> {
  if ((await adb('shell', `pm list packages ${testApp}`)) !== '') await adb('uninstall', testApp)
}
/**
 * Installs the test app afresh. After an update of an app that is open,
 * Android opens it again by itself, without the extras and possibly after
 * startTestApp's force-stop, whose start then only brings it to the front.
 */
async function installTestApp(): Promise<void> {
  const apk = path.resolve(required('MAESTRO_D_WEBVIEW_APK'))
  say(`$ adb install ${path.basename(apk)}`)
  await removeTestApp()
  await adb('install', apk)
}

async function startTestApp(bench: Bench, name: string, debug: boolean): Promise<void> {
  await shell(`am force-stop ${testApp}`)
  await shell(`am start -W -n ${testApp}/.MainActivity --es url '${bench.page(name)}' --ez debug ${debug}`)
}

/** Starts a script with a wait for the page's own script, for a page the app just opened. */
const titled = "while (!document.title.includes(': ')) await new Promise(r => setTimeout(r, 50)); "

const scenarios: Record<string, { title: string; run: (bench: Bench) => Promise<void> }> = {
  W1: {
    title: "document.title in Chrome's page",
    async run(bench) {
      await openInChrome(bench, 'one')
      assert.equal(await evaluate(bench.dev, 'return document.title'), 'Mason web page: one')
      const file = path.join(bench.dir, 'title.yaml')
      const yaml = [
        `appId: ${chrome}`,
        '---',
        '- evalWebViewScript:',
        '    script: return document.title',
        '    output: title',
        '- assertTrue: "${title == \'Mason web page: one\'}"',
        ''
      ].join('\n')
      await writeFile(file, yaml)
      say(`title.yaml:\n${yaml}`)
      await answer('flow title.yaml', async () => await bench.dev.flow({ file }))
    }
  },
  W2: {
    title: 'result formats',
    async run(bench) {
      await openInChrome(bench, 'formats')
      const cases: Array<[string, string]> = [
        ["return 'text'", 'text'],
        ['return 1234567890', '1234567890'],
        ['return true', 'true'],
        ["return {b: 1, a: [true, null, 'é']}", '{"b":1,"a":[true,null,"é"]}'],
        ["return [1, 'two']", '[1,"two"]']
      ]
      for (const [script, want] of cases) assert.equal(await evaluate(bench.dev, script), want)
      // An empty answer may come without its data.
      assert.equal((await evaluate(bench.dev, 'return')) ?? '', '')
      const thrown = await failure(async () => await evaluate(bench.dev, "throw new TypeError('boom from the page')"))
      assert.match(thrown.message, /TypeError: boom from the page/)
      const file = path.join(bench.dir, 'env.js')
      await writeFile(file, "return window.__env.GREETING + ', ' + document.title // the last line is a comment")
      const env = { GREETING: 'Hello' }
      const got = await answer(`runWebViewScript ${JSON.stringify({ file: 'env.js', env })}`, async () =>
        await bench.dev.runWebViewScript({ file, env }))
      assert.equal(got, 'Hello, Mason web page: formats')
    }
  },
  W3: {
    title: 'the tab on screen, with others open',
    async run(bench) {
      await openInChrome(bench, 'first')
      const second = await openInChrome(bench, 'second')
      await openInChrome(bench, 'third')
      const before = await tabs()
      const back = before.find(tab => tab.url === second)
      assert.ok(back)
      say(`Chrome has ${before.length} tabs; back to the second`)
      await withChrome(async get => await get(`/json/activate/${back.id}`))
      await sleep(1500)
      assert.equal(await evaluate(bench.dev, 'return location.href'), second)
      const after = await tabs()
      say(`Chrome has ${after.length} tabs`)
      assert.deepEqual(after.map(tab => tab.id).sort(), before.map(tab => tab.id).sort())
    }
  },
  W4: {
    title: "an app's WebView",
    async run(bench) {
      await openInChrome(bench, 'behind')
      await installTestApp()
      await startTestApp(bench, 'app', true)
      assert.notEqual(await shell(`pidof ${chrome}`), '', 'Chrome is not running behind the app')
      assert.equal(await evaluate(bench.dev, titled + 'return document.title'), 'Mason web page: app')
      await startTestApp(bench, 'app', false)
      const off = await failure(async () => await evaluate(bench.dev, 'return document.title', 4000))
      assert.ok(off.message.includes(testApp), off.message)
      assert.match(off.message, /setWebContentsDebuggingEnabled/)
      assert.ok(off.ms >= 3800 && off.ms < 7000, `failed after ${off.ms} ms`)
    }
  },
  W5: {
    title: 'waiting for a page',
    async run(bench) {
      await openInChrome(bench, 'later')
      await answer('pressKey "home"', async () => await bench.dev.pressKey('home'))
      await sleep(1000)
      const none = await failure(async () => await evaluate(bench.dev, 'return document.title', 3000))
      assert.match(none.message, /no page to run the script in after 3s: \S+/)
      assert.ok(none.ms >= 2800 && none.ms < 6000, `failed after ${none.ms} ms`)
      const title = evaluate(bench.dev, 'return document.title')
      const [got] = await Promise.all([
        title,
        sleep(2000).then(async () =>
          await shell(`am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p ${chrome}`))
      ])
      assert.equal(got, 'Mason web page: later')
    }
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { only: { type: 'string' } } })
  const ids = values.only == null ? Object.keys(scenarios) : values.only.split(',').map(id => id.trim())
  for (const id of ids) assert.ok(id in scenarios, `no scenario ${id}; there are ${Object.keys(scenarios).join(', ')}`)

  const client = (await import(pathToFileURL(path.join(clientRoot, 'dist', 'esm', 'index.js')).href)) as Client
  const md = await client.MaestroD.connect({ hub, token })
  const dir = await mkdtemp(path.join(tmpdir(), 'androidWebPage-'))
  const events: unknown[] = []
  const html = await readFile(pageFile)
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/event') {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', chunk => (body += chunk))
      req.on('end', () => {
        events.push(JSON.parse(body))
        say(`  page event ${body}`)
        res.writeHead(204).end()
      })
      return
    }
    if (req.url?.startsWith('/?') !== true) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  const origin = `http://localhost:${port}`

  const failed: string[] = []
  let dev: MaestroDevice | undefined
  try {
    // The phone is touched only under the lease.
    dev = await md.lease({ device, description: 'androidWebPage.e2e.ts' })
    say(`leased ${device}`)
    await adb('reverse', `tcp:${port}`, `tcp:${port}`)
    say(`${await adb('shell', 'getprop ro.product.model')}, Android ${await adb('shell', 'getprop ro.build.version.release')}`)
    say(`Chrome ${/versionName=(\S+)/.exec(await adb('shell', `dumpsys package ${chrome}`))?.[1] ?? 'is not installed'}`)
    const services = await adb('shell', 'settings get secure enabled_accessibility_services')
    assert.ok(services === '' || services === 'null', `accessibility services are on: ${services}`)
    say('no accessibility service is on')
    await adb('shell', 'input keyevent KEYCODE_WAKEUP')

    const bench: Bench = { dev, dir, events, page: name => `${origin}/?name=${encodeURIComponent(name)}` }
    for (const id of ids) {
      const { title, run: scenario } = scenarios[id]
      say(`--- ${id}: ${title}`)
      try {
        await scenario(bench)
        say(`PASS ${id}`)
      } catch (error) {
        failed.push(id)
        say(`FAIL ${id}: ${messageOf(error)}`)
      }
    }
  } finally {
    // Every part of the cleanup is tried, whatever failed before it.
    const cleanup = async (what: string, part: () => Promise<unknown>): Promise<void> => {
      await part().catch((error: unknown) => say(`could not ${what}: ${messageOf(error)}`))
    }
    if (dev != null) {
      const leased = dev
      await cleanup("close this run's tabs", async () => {
        const ours = (await tabs()).filter(tab => tab.url.startsWith(`${origin}/`))
        await withChrome(async get => {
          for (const tab of ours) await get(`/json/close/${tab.id}`)
        })
        say(`closed the ${ours.length} tabs this run opened`)
      })
      await cleanup('remove the test app', removeTestApp)
      await cleanup('remove the reverse forward', async () => await adb('reverse', '--remove', `tcp:${port}`))
      await cleanup('release the phone', async () => await leased.release())
    }
    await cleanup('close the client', async () => await md.close())
    server.closeAllConnections()
    server.close()
    await rm(dir, { recursive: true })
  }
  say(failed.length === 0 ? `${ids.length} scenarios passed` : `failed: ${failed.join(', ')}`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch((error: unknown) => {
  say(`FAIL ${messageOf(error)}`)
  process.exitCode = 1
})
