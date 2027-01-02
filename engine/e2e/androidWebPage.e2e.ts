// Web pages on a physical Android phone, end to end: evalWebViewScript,
// runWebViewScript, and queries, taps and typing by text, in Chrome's tab on
// screen and in an app's WebView, driven through this repository's JavaScript
// client (npm/maestro-d) and a hub.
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
//   W6. In Chrome, the page's text is found, a button is tapped by its text,
//       and the text that goes away is no longer visible. With
//       MAESTRO_D_SCREENSHOTS=<dir>, a screenshot of the page after the tap.
//   W7. A small target at each end of the page is tapped with the toolbar
//       shown, hidden by scrolling, the keyboard up, the page pinch-zoomed,
//       and in landscape.
//   W8. A row below the fold, a match below another and by index and id, links
//       in a heading and a paragraph, and a count.
//   W9. Typing into a field found by its placeholder and into a password
//       field; the hierarchy has the page's text and not the password. Text
//       goes in after a value longer than its field, and is erased whole.
//   W10. The test app's WebView: found and tapped by text.
//   W11. The same steps on Android Settings, with the median time of each, to
//       compare the build under test with another one's.
//   W12. A page that does not answer is never "not visible", and the
//       hierarchy is then the native one.
//   W14. A page of 50,000 nodes, at its end. The hub's log has the time of
//       each read ("web page: ... read in").
//   W15. With Chrome's data new, one openBrowser, and again one openLink,
//       opens the page: no step for Chrome's first-run screens. The page's form
//       is filled and its button tapped, and the time of the next links is
//       printed. Chrome must be the phone's default browser: no app is named.
//       It clears Chrome's data, so it runs only when --only names it, and only
//       where no account is signed in. It leaves Chrome past its first run.
//       MAESTRO_D_SCREENSHOTS works as in W6.
//
// W13 is hubMesh.e2e.ts on Android Settings.
//
// It leases the phone and releases it at the end. It closes the tabs it
// opened and removes the test app. Each check is printed with the command and
// its answer, never the hub's token, and the script exits 1 when one fails.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
const settings = 'com.android.settings'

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
  events: PageEvent[]
}
/** A click, as the page tells of it. */
interface PageEvent {
  type: string
  page: string
  target: string
  trusted: boolean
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
async function openInChrome(bench: Bench, name: string, query = ''): Promise<string> {
  const url = bench.page(name) + query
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

type StepName =
  | 'assertNotVisible'
  | 'assertScreenshot'
  | 'assertVisible'
  | 'eraseText'
  | 'inputText'
  | 'scrollUntilVisible'
  | 'setOrientation'
  | 'tapOn'
/** Runs one step by its name, and returns how long it took. */
async function step(bench: Bench, name: StepName, params: Record<string, unknown>): Promise<number> {
  const t0 = Date.now()
  await answer(`${name} ${JSON.stringify(params)}`, async () => await bench.dev[name](params))
  return Date.now() - t0
}

/** Taps, and checks that the page got one real click, on the element with that id. */
async function click(bench: Bench, target: string, params: Record<string, unknown>): Promise<void> {
  bench.events.length = 0
  await step(bench, 'tapOn', params)
  for (const deadline = Date.now() + 5000; bench.events.length === 0 && Date.now() < deadline; ) await sleep(50)
  await sleep(200)
  const got = bench.events.map(({ target, trusted }) => ({ target, trusted }))
  assert.deepEqual(got, [{ target, trusted: true }], `the page got ${JSON.stringify(got)}`)
}

/** Keeps a screenshot where the run wants them. */
async function shot(bench: Bench, name: string): Promise<void> {
  const shots = optional('MAESTRO_D_SCREENSHOTS')
  if (shots == null) return
  await mkdir(shots, { recursive: true })
  await writeFile(path.join(shots, `${name}.png`), await bench.dev.screenshot())
}

/** The page's answer to a script that returns an object. */
async function ask<T>(bench: Bench, script: string): Promise<T> {
  return JSON.parse(String(await evaluate(bench.dev, script))) as T
}

/** What the page says of its visible part, once it no longer changes. */
interface Sight {
  scale: number
  width: number
  height: number
  innerHeight: number
}
async function settled(bench: Bench): Promise<Sight> {
  const read = async (): Promise<Sight> => await ask<Sight>(bench, 'return placeEdges()')
  let last = await read()
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; ) {
    await sleep(700)
    const now = await read()
    if (JSON.stringify(now) === JSON.stringify(last)) return now
    last = now
  }
  throw new Error('the page does not come to rest')
}
/** Taps the small target at each end of what is visible of the page. */
async function clickEdges(bench: Bench): Promise<void> {
  await click(bench, 'edge-top', { text: 'Near top' })
  await click(bench, 'edge-bottom', { text: 'Near bottom' })
}

/** Pinches Chrome's page on screen, past the driver. */
async function pinch(url: string, scaleFactor: number): Promise<void> {
  const tab = (await tabs()).find(tab => tab.url === url)
  assert.ok(tab)
  const port = await adb('forward', 'tcp:0', 'localabstract:chrome_devtools_remote')
  const socket = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${tab.id}`)
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the pinch got no answer')), 20_000)
      socket.onerror = () => reject(new Error('no connection to the page for the pinch'))
      socket.onopen = () => {
        const params = { x: 200, y: 300, scaleFactor, relativeSpeed: 400, gestureSourceType: 'touch' }
        say(`$ Input.synthesizePinchGesture ${JSON.stringify(params)}`)
        socket.send(JSON.stringify({ id: 1, method: 'Input.synthesizePinchGesture', params }))
      }
      socket.onmessage = event => {
        const reply = JSON.parse(String(event.data)) as { id?: number; error?: { message: string } }
        if (reply.id !== 1) return
        clearTimeout(timer)
        if (reply.error == null) resolve()
        else reject(new Error(reply.error.message))
      }
    })
  } finally {
    socket.close()
    await adb('forward', '--remove', `tcp:${port}`)
  }
}

/** Starts Android's Settings at its first screen. */
async function openSettings(): Promise<void> {
  await shell(`am force-stop ${settings}`)
  await shell(`am start -W -a android.settings.SETTINGS -p ${settings}`)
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
  },
  W6: {
    title: "queries and a tap by text in Chrome's page",
    async run(bench) {
      await openInChrome(bench, 'queries')
      const ms = await step(bench, 'assertVisible', { text: 'No click yet' })
      assert.ok(ms < 3000, `assertVisible took ${ms} ms`)
      await click(bench, 'press', { text: 'Press here' })
      await step(bench, 'assertVisible', { text: 'Clicked press' })
      await step(bench, 'assertNotVisible', { text: 'No click yet' })
      await shot(bench, 'W6')
    }
  },
  W7: {
    title: "a target at each end of Chrome's page",
    async run(bench) {
      const url = await openInChrome(bench, 'edges')
      say('the toolbar shown')
      const shown = await settled(bench)
      await clickEdges(bench)

      say('the toolbar hidden by scrolling')
      for (let i = 0; i < 3; i++) await answer('scroll', async () => await bench.dev.scroll())
      const hidden = await settled(bench)
      assert.ok(hidden.innerHeight > shown.innerHeight, 'the toolbar is not hidden')
      await clickEdges(bench)

      say('the keyboard up')
      await openInChrome(bench, 'edges with the keyboard')
      await step(bench, 'inputText', { id: 'field', text: 'abc' })
      const typing = await settled(bench)
      assert.ok(typing.height < shown.height - 100, 'the keyboard is not up')
      await clickEdges(bench)
      const still = await settled(bench)
      assert.ok(still.height < shown.height - 100, 'the keyboard went away')
      await answer('hideKeyboard', async () => await bench.dev.hideKeyboard())

      say('the page zoomed')
      const zoomed = await openInChrome(bench, 'edges zoomed')
      await pinch(zoomed, 2)
      const near = await settled(bench)
      assert.ok(near.scale > 1.5, `the page's scale is ${near.scale}`)
      await clickEdges(bench)
      assert.notEqual(zoomed, url)

      say('landscape')
      try {
        await openInChrome(bench, 'edges in landscape')
        await step(bench, 'setOrientation', { orientation: 'LANDSCAPE' })
        await sleep(1500)
        const wide = await settled(bench)
        assert.ok(wide.width > wide.height, 'the page is not in landscape')
        await clickEdges(bench)
      } finally {
        await step(bench, 'setOrientation', { orientation: 'PORTRAIT' })
        await sleep(1500)
      }
    }
  },
  W8: {
    title: 'scrolling, relations, indexes, ids and counts in a page',
    async run(bench) {
      await openInChrome(bench, 'finding')
      await evaluate(bench.dev, "document.getElementById('cards').scrollIntoView()")
      await sleep(500)
      await step(bench, 'assertVisible', { text: 'Choose', count: '3' })
      await click(bench, 'choose-beta', { text: 'Choose', below: { text: 'Beta' } })
      await click(bench, 'choose-gamma', { text: 'Choose', index: '2' })
      await click(bench, 'choose-alpha', { id: 'choose-alpha' })
      await evaluate(bench.dev, "document.getElementById('headline').scrollIntoView({ block: 'center' })")
      await sleep(500)
      await click(bench, 'headline', { text: 'Read the headline' })
      await click(bench, 'terms', { text: 'Terms of use' })
      await step(bench, 'scrollUntilVisible', { element: { text: 'Row 45' } })
      await click(bench, 'row-45', { text: 'Row 45' })
    }
  },
  W9: {
    title: 'typing into a page, and a password',
    async run(bench) {
      await openInChrome(bench, 'typing')
      await click(bench, 'field', { text: 'Your name' })
      await step(bench, 'inputText', { text: 'Ann Lee 42' })
      const password = 'n0t-in-the-tree'
      await step(bench, 'inputText', { id: 'secret', text: password })
      const held = await ask<string[]>(bench, "return ['field', 'secret'].map(id => document.getElementById(id).value)")
      assert.deepEqual(held, ['Ann Lee 42', password])
      const raw = String(await bench.dev.hierarchyRaw())
      const tree = JSON.stringify(await bench.dev.hierarchy())
      for (const text of [raw, tree]) {
        assert.ok(text.includes('Ann Lee 42'), "the hierarchy has not the page's text")
        assert.ok(!text.includes(password), 'the password is in the hierarchy')
      }
      say(`the hierarchy (${raw.length} characters) has the page's text and not the password`)

      // The tap lands in the middle of the value.
      const long = 'somebody.with.quite.a.long.name@example.com'
      const value = async (): Promise<unknown> => await evaluate(bench.dev, "return document.getElementById('field').value")
      for (const type of ['text', 'email']) {
        await evaluate(bench.dev, `Object.assign(document.getElementById('field'), ${JSON.stringify({ type, value: long })}).blur()`)
        await step(bench, 'inputText', { id: 'field', text: '.42' })
        assert.equal(await value(), `${long}.42`)
        await step(bench, 'tapOn', { id: 'field' })
        await step(bench, 'eraseText', {})
        assert.equal((await value()) ?? '', '')
      }
    }
  },
  W10: {
    title: "queries and a tap by text in an app's WebView",
    async run(bench) {
      await installTestApp()
      await startTestApp(bench, 'app queries', true)
      await step(bench, 'assertVisible', { text: 'No click yet' })
      await click(bench, 'press', { text: 'Press here' })
      await step(bench, 'assertVisible', { text: 'Clicked press' })
      await step(bench, 'assertNotVisible', { text: 'No click yet' })
    }
  },
  W11: {
    title: 'the same steps in Settings',
    async run(bench) {
      const times: Record<string, number[]> = {}
      const timed = async (label: string, name: StepName, params: Record<string, unknown>): Promise<void> => {
        ;(times[label] ??= []).push(await step(bench, name, params))
      }
      for (let round = 1; round <= 5; round++) {
        await openSettings()
        await timed('assertVisible', 'assertVisible', { text: 'Network & internet' })
        await timed('assertNotVisible', 'assertNotVisible', { text: 'No such setting' })
        await timed('scrollUntilVisible', 'scrollUntilVisible', { element: { text: 'About phone' } })
        await timed('tapOn', 'tapOn', { text: 'About phone' })
        await timed('assertVisible after a tap', 'assertVisible', { text: 'Device name' })
        const baseline = path.join(bench.dir, `settings-${round}.png`)
        await sleep(1500)
        await writeFile(baseline, await bench.dev.screenshot())
        await timed('assertScreenshot with a mask', 'assertScreenshot', {
          path: baseline,
          mask: [{ text: 'Device name' }],
          thresholdPercentage: '95'
        })
      }
      const median = (all: number[]): number => all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)]
      for (const [label, all] of Object.entries(times)) say(`median of ${label}: ${median(all)} ms (${all.join(', ')})`)
      await shell(`am force-stop ${settings}`)
    }
  },
  W12: {
    title: 'a page that does not answer',
    async run(bench) {
      await openInChrome(bench, 'stalled')
      await step(bench, 'assertVisible', { text: 'No click yet' })
      const native = String(await bench.dev.hierarchyRaw())
      assert.ok(native.includes('No click yet'))
      await evaluate(bench.dev, 'stall(8000)')
      await sleep(400)
      const stalled = await failure(async () => await step(bench, 'assertNotVisible', { text: 'No click yet', timeout: 4000 }))
      assert.match(stalled.message, /could not be read: .*did not answer/)
      const during = String(await bench.dev.hierarchyRaw())
      assert.ok(during.includes('compositor_view_holder') && !during.includes('No click yet'), 'the hierarchy is not the native one')
      say(`the hierarchy is the native tree (${during.length} characters, ${native.length} with the page)`)
      await sleep(5000)
      await step(bench, 'assertVisible', { text: 'No click yet' })
    }
  },
  W14: {
    title: 'a page of 50,000 nodes at its end',
    async run(bench) {
      await openInChrome(bench, 'large', '&nodes=50000')
      const nodes = await evaluate(bench.dev, "return document.querySelectorAll('*').length")
      say(`the page has ${String(nodes)} elements`)
      await evaluate(bench.dev, 'scrollTo(0, 1e9)')
      await sleep(1000)
      await step(bench, 'assertVisible', { text: 'The last row' })
      await click(bench, 'last-row', { text: 'The last row' })
      await step(bench, 'assertNotVisible', { text: 'Nowhere in the page' })
      await evaluate(bench.dev, 'scrollBy(0, -5 * innerHeight)')
      await sleep(1000)
      await step(bench, 'scrollUntilVisible', { element: { text: 'The last row' }, timeout: 60000 })
      await click(bench, 'last-row', { text: 'The last row' })
    }
  },
  W15: {
    title: "a link while Chrome's data is new",
    async run(bench) {
      const counts = accountCounts(await adb('shell', 'dumpsys account'))
      assert.ok(counts.length > 0, "the phone did not say how many accounts it has: Chrome's data stays")
      assert.ok(counts.every(count => count === 0), `the phone's users have ${counts.join(', ')} accounts: Chrome's data stays`)
      say(`no account is on the phone (${String(counts.length)} user)`)
      const browser = await adb('shell', 'cmd package resolve-activity --brief -a android.intent.action.VIEW -c android.intent.category.DEFAULT -d http://localhost/')
      assert.match(browser, new RegExp(`^${chrome}/`, 'm'), `the phone opens links in ${browser}`)
      for (const name of ['openBrowser', 'openLink'] as const) {
        await answer(`clearState ${chrome}`, async () => await bench.dev.clearState(chrome))
        await answer(`${name} ${bench.page(name)}`, async () => await bench.dev[name](bench.page(name)))
        // What Chrome still asks would come over the page within this time.
        await sleep(5000)
        const screen = String(await bench.dev.hierarchyRaw())
        assert.ok(screen.includes('compositor_view_holder'), "Chrome's page view is not on the screen")
        assert.ok(!/signin_fre_dismiss_button|notification_permission_rationale/.test(screen), 'a screen of the first run is left')
        say("  5 s later: Chrome's page view is there, no screen of the first run")
        await step(bench, 'assertVisible', { text: `Mason web page: ${name}` })
      }
      for (const name of ['second', 'third']) {
        await answer(`openLink ${bench.page(name)}`, async () => await bench.dev.openLink(bench.page(name)))
        await step(bench, 'assertVisible', { text: `Mason web page: ${name}` })
      }
      await step(bench, 'tapOn', { text: 'Your name' })
      await step(bench, 'inputText', { text: '4711' })
      await step(bench, 'tapOn', { id: 'secret' })
      await step(bench, 'inputText', { text: '0815' })
      assert.deepEqual(await ask(bench, 'return [field.value, secret.value]'), ['4711', '0815'])
      await click(bench, 'press', { text: 'Press here' })
      await shot(bench, 'W15')
    }
  }
}

/** How many accounts each user of the phone has, as `dumpsys account` says; empty when it says nothing. */
function accountCounts(dump: string): number[] {
  return [...dump.matchAll(/^\s*Accounts: (\d+)\s*$/gm)].map(match => Number(match[1]))
}

/** The scenarios a run without --only leaves out: they clear data on the phone. */
const onlyByName = ['W15']

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { only: { type: 'string' } } })
  const ids = values.only == null ? Object.keys(scenarios).filter(id => !onlyByName.includes(id)) : values.only.split(',').map(id => id.trim())
  for (const id of ids) assert.ok(id in scenarios, `no scenario ${id}; there are ${Object.keys(scenarios).join(', ')}`)

  const client = (await import(pathToFileURL(path.join(clientRoot, 'dist', 'esm', 'index.js')).href)) as Client
  const md = await client.MaestroD.connect({ hub, token })
  const dir = await mkdtemp(path.join(tmpdir(), 'androidWebPage-'))
  const events: PageEvent[] = []
  const html = await readFile(pageFile)
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/event') {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', chunk => (body += chunk))
      req.on('end', () => {
        events.push(JSON.parse(body) as PageEvent)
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
