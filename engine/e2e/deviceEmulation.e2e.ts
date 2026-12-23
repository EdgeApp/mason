// Device emulation end to end: setDeviceEmulation, resetDeviceEmulation and
// getDeviceEmulation on a real device, through this repository's JavaScript
// client (npm/mason), the mason CLI, REST and a flow, on a daemon of the
// script's own.
//
// The script stands alone, as the other scripts here do: Node strips its
// types (Node 22.18 or later runs a .ts file as is). Build the binaries and
// the client first:
//
//   make engine-build && (cd npm/mason && npm install && npm run build)
//   cd engine && MASON_CLI_BIN=$PWD/../dist/engine/bin/mason \
//     [MASON_E2E_SCRATCH=<scratch directory, default $TMPDIR/mason-device-emulation-e2e>] \
//     [MASON_E2E_HTTP_PORT=<a free port, default 7522>] \
//     node e2e/deviceEmulation.e2e.ts --surface browser [--device <id>] [--only E1,E2,…]
//
// The page the script serves shows what it sees of every emulated setting,
// live, and the Accept-Language it was requested with.
//
// On the browser (--surface browser, a headless browser of its own):
//
// E1 sets every key, with setDarkMode before it and, in a second pass, after
// it. The page shows every value, again after openLink and in a new tab.
// Resetting timezone changes the zone alone, and a bare reset gives back the
// first reading. A session that starts after a detach shows it too.
// E2 checks that an unknown zone, an unknown feature and an empty call
// answer USAGE and change nothing.
// E3 runs the same set, get and reset through the CLI, REST, the client and
// a flow: all answer the same data.
//
// Every action is printed as a `$ ` line followed by what it returned, so
// the output is the scenario's log; the page's address is printed as
// <host>. The script exits 1 at the end when any scenario failed.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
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
const DAEMON = 'deviceEmulation'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : undefined
}
function required(key: string): string {
  const v = process.env[key]
  if (v == null || v === '') throw new Error(`${key} is required`)
  return v
}
const bin = required('MASON_CLI_BIN')
const scratch =
  process.env.MASON_E2E_SCRATCH ??
  path.join(tmpdir(), 'mason-device-emulation-e2e')
const restAddress = `127.0.0.1:${process.env.MASON_E2E_HTTP_PORT ?? '7522'}`
const surface = arg('surface') ?? ''
const device = arg('device') ?? 'web-1'
const only = arg('only')
  ?.split(',')
  .map((s) => s.trim())

const started = Date.now()
let pageHost = ''
let token = ''
function redact(line: string): string {
  const out = pageHost === '' ? line : line.split(pageHost).join('<host>')
  return token === '' ? out : out.split(token).join('<token>')
}
function say(line: string): void {
  const at = ((Date.now() - started) / 1000).toFixed(1).padStart(6)
  console.log(redact(`+${at}s ${line}`))
}
function show(cmd: string): void {
  console.log(redact(`$ ${cmd}`))
}
function print(value: unknown): void {
  console.log(redact(JSON.stringify(value, null, 2)))
}

// --- the client --------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
let mason: any
let dev: any
/* eslint-enable @typescript-eslint/no-explicit-any */
let isMasonError: (err: unknown, code?: string) => boolean

type Emulation = Record<string, unknown>

/** Runs one command through the client, prints it and returns its data. */
async function step(name: string, params?: unknown): Promise<unknown> {
  show(`dev.${name}(${params === undefined ? '' : JSON.stringify(params)})`)
  const { data } = await dev[name](params)
  if (data !== undefined) print(data)
  return data
}

async function stepFails(
  name: string,
  params: unknown,
  code: string,
): Promise<void> {
  show(`dev.${name}(${JSON.stringify(params)})`)
  await assert.rejects(
    async () => await dev[name](params),
    (err: unknown) => {
      const e = err as { code?: string; message?: string }
      console.log(redact(`  rejected ${e.code ?? '?'}: ${e.message ?? ''}`))
      return isMasonError(err, code)
    },
    `${name} did not fail with ${code}`,
  )
}

// --- the page ----------------------------------------------------------------

let server: Server
let pageURL = ''

const pageHTML = (accept: string): string => `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, viewport-fit=cover">
<title>Device emulation</title>
<style>
  body { margin: 0; font: 20px/1.7 sans-serif; background: #fff; color: #111 }
  main { padding: 24px }
  td { padding: 0 24px 0 0 }
  #insets { position: fixed; visibility: hidden; padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left) }
  @media (prefers-color-scheme: dark) { body { background: #111827; color: #f9fafb } }
</style></head>
<body><div id="insets"></div><main><h1>Device emulation</h1><table id="t"></table></main>
<script>
const accept = ${JSON.stringify(accept)}
const pick = (feature, values) => values.find((v) => matchMedia('(' + feature + ': ' + v + ')').matches) ?? '?'
function read() {
  const intl = Intl.DateTimeFormat().resolvedOptions()
  return {
    'time zone': intl.timeZone,
    'offset of 2026-01-01 (min)': new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset(),
    'Intl locale': intl.locale,
    'navigator.languages': navigator.languages.join(),
    'Accept-Language': accept,
    'prefers-reduced-motion': pick('prefers-reduced-motion', ['reduce', 'no-preference']),
    'prefers-contrast': pick('prefers-contrast', ['more', 'less', 'custom', 'no-preference']),
    'prefers-color-scheme': pick('prefers-color-scheme', ['dark', 'light']),
    'forced-colors': pick('forced-colors', ['active', 'none']),
    'media': matchMedia('print').matches ? 'print' : 'screen',
    'pointer': pick('pointer', ['coarse', 'fine', 'none']),
    'hover': pick('hover', ['hover', 'none']),
    'maxTouchPoints': navigator.maxTouchPoints,
    'safe-area insets': getComputedStyle(document.getElementById('insets')).padding,
  }
}
function draw() {
  document.getElementById('t').innerHTML = Object.entries(read()).map(([k, v]) => '<tr><td>' + k + '</td><td><b>' + v + '</b></td></tr>').join('')
}
draw()
setInterval(draw, 250)
</script></body></html>`

async function servePage(): Promise<void> {
  server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(pageHTML(req.headers['accept-language'] ?? ''))
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const addr = server.address()
  pageHost = `127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  pageURL = `http://${pageHost}/`
}

type Reading = Record<string, string | number>

async function readPage(label: string): Promise<Reading> {
  show(`the page, ${label}`)
  const { data } = await dev.evalBrowserScript({
    script: 'return JSON.stringify(read())',
  })
  const reading = JSON.parse(data) as Reading
  print(reading)
  return reading
}

// --- the browser -------------------------------------------------------------

const insets = { top: 59, bottom: 34, left: 0, right: 0 }
// everyKey leaves the colour scheme to setDarkMode.
const everyKey = {
  timezone: 'America/New_York',
  locale: 'en-GB',
  mediaFeatures: {
    'prefers-reduced-motion': 'reduce',
    'prefers-contrast': 'more',
    'forced-colors': 'active',
  },
  media: 'print',
  touch: { enabled: true, maxTouchPoints: 5 },
  safeAreaInsets: insets,
}
const emulatedReading: Reading = {
  'time zone': 'America/New_York',
  'offset of 2026-01-01 (min)': 300,
  'Intl locale': 'en-GB',
  'navigator.languages': 'en-GB,en',
  'Accept-Language': 'en-GB,en;q=0.9',
  'prefers-reduced-motion': 'reduce',
  'prefers-contrast': 'more',
  'forced-colors': 'active',
  media: 'print',
  pointer: 'coarse',
  hover: 'none',
  maxTouchPoints: 5,
  'safe-area insets': '59px 0px 34px',
}
const NOTHING: Emulation = { mediaFeatures: {} }

async function attachBrowser(): Promise<Reading> {
  show(`mason.attach({ device: '${device}', platform: 'web' })`)
  dev = await mason.attach({ device, platform: 'web' })
  await step('openLink', pageURL)
  return await readPage('with nothing emulated')
}

async function emulateEverything(
  first: Reading,
  everyReading: Reading,
): Promise<void> {
  // The page was requested before the locale was set.
  assert.deepEqual(await readPage('without a reload'), {
    ...everyReading,
    'Accept-Language': first['Accept-Language'],
  })
  await step('openLink', `${pageURL}?next`)
  assert.deepEqual(await readPage('after openLink'), everyReading)
  await step('openTab', { url: `${pageURL}?tab`, tabLabel: 'second' })
  assert.deepEqual(await readPage('in a new tab'), everyReading)
}

const browserScenarios: Record<string, () => Promise<void>> = {
  E1: async () => {
    const first = await attachBrowser()
    // The scheme this browser does not start with.
    const dark = first['prefers-color-scheme'] !== 'dark'
    const scheme = { 'prefers-color-scheme': dark ? 'dark' : 'light' }
    const everyReading: Reading = { ...emulatedReading, ...scheme }
    const everyState: Emulation = {
      ...everyKey,
      mediaFeatures: { ...everyKey.mediaFeatures, ...scheme },
    }
    assert.notEqual(first['time zone'], everyReading['time zone'])
    for (const pass of ['setDarkMode first', 'setDarkMode last']) {
      say(pass)
      if (pass === 'setDarkMode first') {
        await step('setDarkMode', dark)
        assert.deepEqual(await step('setDeviceEmulation', everyKey), everyState)
      } else {
        await step('setDeviceEmulation', everyKey)
        await step('setDarkMode', dark)
        assert.deepEqual(await step('getDeviceEmulation'), everyState)
      }
      await emulateEverything(first, everyReading)
      const shot = path.join(scratch, 'browser-emulated.png')
      show(`dev.screenshot() > ${path.basename(shot)}`)
      await writeFile(shot, await dev.screenshot())

      const { timezone: _, ...rest } = everyState
      assert.deepEqual(
        await step('resetDeviceEmulation', { keys: ['timezone'] }),
        rest,
      )
      assert.deepEqual(await readPage('with timezone reset'), {
        ...everyReading,
        'time zone': first['time zone'],
        'offset of 2026-01-01 (min)': first['offset of 2026-01-01 (min)'],
      })
      assert.deepEqual(await step('resetDeviceEmulation'), NOTHING)
      assert.deepEqual(await readPage('reset, without a reload'), {
        ...first,
        'Accept-Language': everyReading['Accept-Language'],
      })
      await step('openLink', pageURL)
      assert.deepEqual(await readPage('reset, after openLink'), first)
      await step('closeTab')
      await step('openLink', pageURL)
      assert.deepEqual(await readPage('reset, in the first tab'), first)
    }
    await step('setDeviceEmulation', everyKey)
    show('dev.detach()')
    await dev.detach()
    assert.deepEqual(await attachBrowser(), first)
    assert.deepEqual(await step('getDeviceEmulation'), NOTHING)
  },

  E2: async () => {
    await attachBrowser()
    const state = await step('setDeviceEmulation', {
      timezone: 'Asia/Tokyo',
      mediaFeatures: { 'prefers-contrast': 'more' },
    })
    const reading = await readPage('before the refusals')
    await stepFails(
      'setDeviceEmulation',
      { timezone: 'Mars/Olympus', locale: 'de-DE' },
      'USAGE',
    )
    await stepFails(
      'setDeviceEmulation',
      { mediaFeatures: { 'prefers-magic': 'on' }, media: 'print' },
      'USAGE',
    )
    await stepFails('setDeviceEmulation', {}, 'USAGE')
    await stepFails('resetDeviceEmulation', { keys: ['zone'] }, 'USAGE')
    assert.deepEqual(await step('getDeviceEmulation'), state)
    assert.deepEqual(await readPage('after the refusals'), reading)
    await step('resetDeviceEmulation')
  },

  E3: async () => {
    await attachBrowser()
    const set = {
      timezone: 'Asia/Tokyo',
      mediaFeatures: { 'prefers-reduced-motion': 'reduce' },
    }
    const answers: Record<string, unknown[]> = {}

    const cli = async (...args: string[]): Promise<unknown> => {
      const argv = ['device', device, ...args, '-n', DAEMON, '--json']
      show(
        `mason ${argv.map((a) => (/[ {]/.test(a) ? `'${a}'` : a)).join(' ')}`,
      )
      const { data } = JSON.parse((await run(bin, argv)).stdout)
      print(data)
      return data
    }
    answers.cli = [
      await cli(
        'setDeviceEmulation',
        '--timezone',
        set.timezone,
        '--mediaFeatures',
        '{"prefers-reduced-motion": "reduce"}',
      ),
      await cli('getDeviceEmulation'),
      await cli('resetDeviceEmulation'),
    ]
    await cli('setDeviceEmulation', '--touch.enabled', 'true')
    assert.deepEqual(await cli('resetDeviceEmulation', '--keys', '[touch]'), {
      mediaFeatures: {},
    })

    const rest = async (name: string, body?: unknown): Promise<unknown> => {
      const url = `http://${restAddress}/v1/devices/${device}/commands/${name}`
      const json = body === undefined ? undefined : JSON.stringify(body)
      show(
        `curl -X POST -H 'Authorization: Bearer <token>' ${url}${json === undefined ? '' : ` -d '${json}'`}`,
      )
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: json,
      })
      const { data } = (await res.json()) as { data?: unknown }
      console.log(`  HTTP ${res.status}`)
      print(data)
      return data
    }
    answers.rest = [
      await rest('setDeviceEmulation', set),
      await rest('getDeviceEmulation'),
      await rest('resetDeviceEmulation'),
    ]
    answers.client = [
      await step('setDeviceEmulation', set),
      await step('getDeviceEmulation'),
      await step('resetDeviceEmulation'),
    ]
    for (const [name, got] of Object.entries(answers))
      assert.deepEqual(got, [set, set, NOTHING], name)

    // The issue's flow, and what it leaves in force.
    const flow = path.join(scratch, 'emulation.yaml')
    await writeFile(
      flow,
      `url: ${pageURL}
env:
  ZONE: America/New_York
---
- openLink: ${pageURL}
- setDeviceEmulation:
    timezone: \${ZONE}
    locale: en-GB
    mediaFeatures:
      prefers-reduced-motion: reduce
      prefers-contrast: more
      prefers-color-scheme: dark
      forced-colors: active
    media: screen
    touch: { enabled: true, maxTouchPoints: 5 }
    safeAreaInsets: { top: 59, bottom: 34, left: 0, right: 0 }
- getDeviceEmulation
- assertVisible: America/New_York
- resetDeviceEmulation: { keys: [locale, media, touch, safeAreaInsets, prefers-contrast, prefers-color-scheme, forced-colors] }
- setDeviceEmulation:
    timezone: Asia/Tokyo
- assertVisible: Asia/Tokyo
`,
    )
    const argv = ['device', device, 'run', flow, '-n', DAEMON]
    show(`mason ${argv.join(' ')}`)
    console.log(redact((await run(bin, argv)).stdout.trim()))
    assert.deepEqual(await cli('getDeviceEmulation'), set)
    assert.deepEqual(await rest('getDeviceEmulation'), set)
    await step('resetDeviceEmulation')
  },
}

// --- main --------------------------------------------------------------------

const surfaces: Record<string, Record<string, () => Promise<void>>> = {
  browser: browserScenarios,
}

async function main(): Promise<void> {
  const scenarios = surfaces[surface]
  if (scenarios === undefined)
    throw new Error(`--surface ${Object.keys(surfaces).join('|')} is required`)
  for (const id of only ?? [])
    if (scenarios[id] === undefined) throw new Error(`no scenario ${id}`)
  await mkdir(scratch, { recursive: true, mode: 0o700 })
  token = randomBytes(24).toString('hex')
  const client = await import(
    pathToFileURL(
      path.join(repoRoot, 'npm', 'mason', 'dist', 'esm', 'index.js'),
    ).href
  )
  isMasonError = client.isMasonError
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
