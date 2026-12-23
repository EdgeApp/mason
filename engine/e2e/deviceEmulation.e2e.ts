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
//     [MAESTRO_D_TEAM_ID=<WebDriverAgent signing team, for a physical iPhone>] \
//     [MAESTRO_D_WDA_BUNDLE_ID=<the bundle id its WebDriverAgent is signed as>] \
//     [MASON_E2E_PAGE_HOST=<this machine's address the iPhone can reach>] \
//     node e2e/deviceEmulation.e2e.ts --surface browser|android|ios [--device <id>] \
//     [--driver uiautomator2|wda|devicelab] [--only E1,E2,…]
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
// On an Android phone (--surface android, by adb serial; adb on the PATH),
// with the page in Chrome, reached through adb reverse. The script reads the
// phone's own settings with adb before the first step, and fails when any
// differs at the end:
//
// E5 sets every key Android has, checks each setting and the page, checks
// that a call which also names touch is UNSUPPORTED and changes nothing,
// resets one key, then all.
// E6 detaches without a reset, after a set of every key and after
// toggleDarkMode alone, then runs a flow that fails with `mason test` and no
// daemon.
//
// On iOS (--surface ios, by UDID), with the page in Safari and the device's
// own settings read with simctl or devicectl in the same way:
//
// E7 runs on a booted simulator, with --driver wda or devicelab, and E8 on
// a physical iPhone, with wda; the one the device is not for is left out.
// Each feature is set on the page already open. A call that names a key iOS
// does not have is UNSUPPORTED and changes nothing. setDarkMode and
// toggleDarkMode share the state. A reset, a detach and the end of a local
// run that fails each restore the device.
//
// Every action is printed as a `$ ` line followed by what it returned, so
// the output is the scenario's log; the page's address is printed as
// <host>. The script exits 1 at the end when any scenario failed.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { homedir, networkInterfaces, tmpdir } from 'node:os'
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
const device = arg('device') ?? (surface === 'browser' ? 'web-1' : '')
const driver = arg('driver') ?? (surface === 'ios' ? 'wda' : 'uiautomator2')
const teamId = process.env.MAESTRO_D_TEAM_ID
const wdaBundleId = process.env.MAESTRO_D_WDA_BUNDLE_ID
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

function without(state: Emulation, key: string): Emulation {
  return Object.fromEntries(Object.entries(state).filter(([k]) => k !== key))
}

async function stepFails(
  name: string,
  params: unknown,
  code: string,
): Promise<string> {
  show(`dev.${name}(${JSON.stringify(params)})`)
  let message = ''
  await assert.rejects(
    async () => await dev[name](params),
    (err: unknown) => {
      const e = err as { code?: string; message?: string }
      message = e.message ?? ''
      console.log(redact(`  rejected ${e.code ?? '?'}: ${message}`))
      return isMasonError(err, code)
    },
    `${name} did not fail with ${code}`,
  )
  return message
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
let drawn = ''
function draw() {
  const rows = Object.entries(read()).map(([k, v]) => '<tr><td>' + k + '</td><td><b>' + v + '</b></td></tr>').join('')
  if (rows === drawn) return
  document.getElementById('t').innerHTML = drawn = rows
  // What a phone's page shows, for a script that cannot read the page. The
  // second frame starts once the first, with these rows, has been painted.
  const body = JSON.stringify(read())
  if (location.search === '?tell') requestAnimationFrame(() => requestAnimationFrame(() => fetch('/reading', { method: 'POST', body })))
}
draw()
setInterval(draw, 250)
</script></body></html>`

/** The page's address: a physical iPhone needs one on the network. */
function pageAddress(): string {
  if (surface !== 'ios' || simulator) return '127.0.0.1'
  const address =
    process.env.MASON_E2E_PAGE_HOST ??
    Object.values(networkInterfaces())
      .flat()
      .find(
        (a) =>
          a?.family === 'IPv4' &&
          !a.internal &&
          !a.address.startsWith('169.254.'),
      )?.address
  if (address === undefined)
    throw new Error('the page needs an address on the network')
  return address
}

async function servePage(): Promise<void> {
  server = createServer((req, res) => {
    if (req.method === 'POST') {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        told = JSON.parse(body) as Reading
        res.end()
      })
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(pageHTML(req.headers['accept-language'] ?? ''))
  })
  const address = pageAddress()
  await new Promise<void>((resolve) => {
    server.listen(0, address, resolve)
  })
  const addr = server.address()
  pageHost = `${address}:${typeof addr === 'object' && addr ? addr.port : 0}`
  pageURL = `http://${pageHost}/`
}

type Reading = Record<string, string | number>

/** The last reading a page opened with ?tell sent. */
let told: Reading | undefined

/** Waits until the phone's page reads everything want names. */
async function pageTells(label: string, want: Reading): Promise<void> {
  show(`the page, ${label}`)
  for (let i = 0; i < 100; i++) {
    if (Object.entries(want).every(([k, v]) => told?.[k] === v)) break
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  print(told)
  assert.deepEqual({ ...told, ...want }, told)
}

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

      const rest = without(everyState, 'timezone')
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

// --- a local run -------------------------------------------------------------

/**
 * Runs a flow that fails with `mason test` and no daemon. emulated answers
 * what the device shows once the flow's emulation is on it.
 */
async function localRunFails(
  flow: string,
  emulated: () => Promise<string | undefined>,
): Promise<void> {
  const argv = ['--platform', surface, '--device', device, '--driver', driver]
  const signing = [
    ...(teamId === undefined ? [] : ['--team-id', teamId]),
    ...(wdaBundleId === undefined ? [] : ['--wda-bundle-id', wdaBundleId]),
  ]
  const rest = ['test', '--output', scratch, flow]
  show(`mason ${[...argv, ...rest].join(' ')}`)
  const started = run(bin, [...argv, ...signing, ...rest], { cwd: scratch })
  const flowRun = started.then(
    () => 0,
    (err: { code?: number; stdout?: string }) => {
      console.log(redact((err.stdout ?? '').trim()))
      return err.code ?? -1
    },
  )
  let ended = false
  void flowRun.finally(() => (ended = true))
  let during: string | undefined
  try {
    while (!ended) {
      during = (await emulated()) ?? during
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  } finally {
    // A read that failed must not leave the run on the device beside the
    // next scenario. The interrupt has it put the device back.
    if (!ended) started.child.kill('SIGINT')
    await flowRun
  }
  console.log(`  during the run: ${during ?? 'nothing emulated'}`)
  const code = await flowRun
  console.log(`  exit ${code}`)
  assert.equal(code, 1, 'the flow did not fail')
  assert.notEqual(during, undefined, 'the run never emulated anything')
}

// --- Android -----------------------------------------------------------------

const CHROME = 'com.android.chrome'

async function adb(...args: string[]): Promise<string> {
  return (await run('adb', ['-s', device, ...args])).stdout.trim()
}

/** The settings the emulation writes, as adb reads them. */
const androidReads: Record<string, string> = {
  timezone: 'getprop persist.sys.timezone',
  'automatic timezone': 'cmd time_zone_detector is_auto_detection_enabled',
  locale: `cmd locale get-app-locales ${CHROME}`,
  window_animation_scale: 'settings get global window_animation_scale',
  transition_animation_scale: 'settings get global transition_animation_scale',
  animator_duration_scale: 'settings get global animator_duration_scale',
  high_text_contrast_enabled: 'settings get secure high_text_contrast_enabled',
  contrast_level: 'settings get secure contrast_level',
  'night mode': 'cmd uimode night',
}

async function readSettings(label: string): Promise<Reading> {
  show(`adb shell, ${label}`)
  const reading: Reading = {}
  for (const [name, cmd] of Object.entries(androidReads)) {
    reading[name] = await adb('shell', cmd)
    console.log(`  ${cmd}  ->  ${reading[name]}`)
  }
  return reading
}

const androidKeys = {
  timezone: 'Asia/Tokyo',
  locale: 'de-DE',
  mediaFeatures: {
    'prefers-reduced-motion': 'reduce',
    'prefers-contrast': 'more',
    'prefers-color-scheme': 'dark',
  },
}
const androidState: Emulation = { ...androidKeys, appId: CHROME }
const androidEmulated: Reading = {
  timezone: 'Asia/Tokyo',
  'automatic timezone': 'false',
  locale: `Locales for ${CHROME} for user 0 are [de-DE]`,
  window_animation_scale: '0',
  transition_animation_scale: '0',
  animator_duration_scale: '0',
  high_text_contrast_enabled: '1',
  contrast_level: '1.0',
  'night mode': 'Night mode: yes',
}

async function attachAndroid(): Promise<void> {
  const options = { device, platform: 'android', driver, appId: CHROME }
  show(`mason.attach(${JSON.stringify(options)})`)
  dev = await mason.attach(options)
}

async function detachSession(): Promise<void> {
  show('dev.detach()')
  await dev.detach()
  dev = undefined
}

const androidScenarios: Record<string, () => Promise<void>> = {
  E5: async () => {
    const first = await readSettings('before the session')
    const { port } = new URL(pageURL)
    await adb('reverse', `tcp:${port}`, `tcp:${port}`)
    try {
      await attachAndroid()
      await step('launchApp', CHROME)
      assert.deepEqual(await step('getDeviceEmulation'), NOTHING)
      // No appId: the locale goes to the app just launched.
      assert.deepEqual(
        await step('setDeviceEmulation', androidKeys),
        androidState,
      )
      assert.deepEqual(await readSettings('emulated'), androidEmulated)
      told = undefined
      await step('openLink', `${pageURL}?tell`)
      await pageTells('emulated', {
        'time zone': 'Asia/Tokyo',
        'prefers-reduced-motion': 'reduce',
        'prefers-contrast': 'more',
        'prefers-color-scheme': 'dark',
      })
      assert.match(String(told?.['navigator.languages']), /^de-DE,/)
      const shot = path.join(scratch, `android-${driver}-emulated.png`)
      show(`dev.screenshot() > ${path.basename(shot)}`)
      await writeFile(shot, await dev.screenshot())

      const refusal = await stepFails(
        'setDeviceEmulation',
        { timezone: 'Europe/Paris', touch: { enabled: true } },
        'UNSUPPORTED',
      )
      assert.match(refusal, /cannot emulate touch;/)
      assert.deepEqual(await step('getDeviceEmulation'), androidState)
      assert.deepEqual(
        await readSettings('after the refusal'),
        androidEmulated,
      )

      const rest = without(androidState, 'timezone')
      assert.deepEqual(
        await step('resetDeviceEmulation', { keys: ['timezone'] }),
        rest,
      )
      assert.deepEqual(await readSettings('with timezone reset'), {
        ...androidEmulated,
        timezone: first.timezone,
        'automatic timezone': first['automatic timezone'],
      })
      assert.deepEqual(await step('resetDeviceEmulation'), NOTHING)
      assert.deepEqual(await readSettings('reset'), first)
      // Chrome starts its screen again when its language changes.
      await step('openLink', `${pageURL}?tell`)
      await pageTells('reset', {
        'time zone': first.timezone,
        'prefers-reduced-motion': 'no-preference',
        'prefers-contrast': 'no-preference',
      })
      await detachSession()
    } finally {
      await adb('reverse', '--remove', `tcp:${port}`)
    }
    assert.deepEqual(await readSettings('after the session'), first)
  },

  E6: async () => {
    const first = await readSettings('before the session')
    await attachAndroid()
    await step('setDeviceEmulation', { ...androidKeys, appId: CHROME })
    assert.deepEqual(await readSettings('emulated'), androidEmulated)
    await detachSession()
    assert.deepEqual(await readSettings('after the session'), first)

    await attachAndroid()
    await step('toggleDarkMode')
    await step('getDeviceEmulation')
    const night = 'night mode'
    const toggled = await readSettings('after toggleDarkMode')
    assert.notEqual(toggled[night], first[night])
    await detachSession()
    assert.deepEqual(await readSettings('after the session'), first)

    // A local run: no daemon, no session.
    const flow = path.join(scratch, 'local-run.yaml')
    await writeFile(
      flow,
      `appId: ${CHROME}
---
- setDeviceEmulation:
    timezone: Asia/Tokyo
- toggleDarkMode
- extendedWaitUntil:
    visible: a text no screen shows
    timeout: 5000
`,
    )
    await localRunFails(flow, async () => {
      const zone = await adb('shell', androidReads.timezone)
      const mode = await adb('shell', androidReads[night])
      return zone === 'Asia/Tokyo' && mode !== first[night]
        ? `${zone}, ${mode}`
        : undefined
    })
    assert.deepEqual(await readSettings('after the local run'), first)
  },
}

// --- iOS ---------------------------------------------------------------------

const SAFARI = 'com.apple.mobilesafari'
/** Whether --device is a simulator, read before the first scenario. */
let simulator = false

async function xcrun(...args: string[]): Promise<string> {
  return (await run('xcrun', args)).stdout.trim()
}

async function isSimulator(): Promise<boolean> {
  const list = JSON.parse(await xcrun('simctl', 'list', 'devices', '-j')) as {
    devices: Record<string, { udid: string }[]>
  }
  return Object.values(list.devices)
    .flat()
    .some((d) => d.udid === device)
}

/** The device's own settings; a phone's are everything devicectl reports. */
async function readIOS(): Promise<Record<string, unknown>> {
  if (!simulator) {
    const file = path.join(scratch, 'appearance.json')
    await xcrun(
      ...['devicectl', 'device', 'info', 'appearance', '--device', device],
      ...['--json-output', file, '-q'],
    )
    const { result } = JSON.parse(await readFile(file, 'utf8'))
    return result
  }
  const motion = ['com.apple.Accessibility', 'ReduceMotionEnabled']
  return {
    reduceMotion: await xcrun(
      ...['simctl', 'spawn', device, 'defaults', 'read', ...motion],
    ).catch(() => 'not set'),
    increaseContrast: await xcrun('simctl', 'ui', device, 'increase_contrast'),
    userInterfaceStyle: await xcrun('simctl', 'ui', device, 'appearance'),
  }
}

async function showIOS(label: string): Promise<Record<string, unknown>> {
  show(
    simulator
      ? `simctl ui, simctl spawn defaults read, ${label}`
      : `devicectl device info appearance, ${label}`,
  )
  // The devicelab runner leaves the simulator shut down.
  if (simulator) await xcrun('simctl', 'bootstatus', device, '-b')
  const settings = await readIOS()
  const shown = { ...settings }
  delete shown.deviceIdentifier
  print(shown)
  return settings
}

/** Attaches, and checks in the daemon's log which driver started. */
async function attachIOS(): Promise<void> {
  const log = path.join(
    process.env.MASON_DAEMON_HOME ?? path.join(homedir(), '.mason', 'daemon'),
    ...['run', DAEMON, 'daemon.log'],
  )
  const from = (await readFile(log, 'utf8')).length
  const options = { device, platform: 'ios', driver, appId: SAFARI }
  show(`mason.attach(${JSON.stringify(options)})`)
  dev = await mason.attach({ ...options, teamId, wdaBundleId })
  const added = (await readFile(log, 'utf8')).slice(from)
  const started = [
    ...(added.includes('Launching devicelab-ios-runner') ? ['devicelab'] : []),
    ...(added.includes('Building WDA for device') ? ['wda'] : []),
  ]
  console.log(`  driver started: ${started.join(', ')}`)
  assert.deepEqual(started, [driver])
}

async function emulateIOS(): Promise<void> {
  const first = await showIOS('before the session')
  const dark = first.userInterfaceStyle === 'dark'
  const scheme = dark ? 'light' : 'dark'
  const every = {
    mediaFeatures: {
      'prefers-reduced-motion': 'reduce',
      'prefers-contrast': 'more',
      'prefers-color-scheme': scheme,
    },
  }
  const defaults: Reading = {
    'prefers-reduced-motion': 'no-preference',
    'prefers-contrast': 'no-preference',
    'prefers-color-scheme': dark ? 'dark' : 'light',
  }
  await attachIOS()
  told = undefined
  await step('launchApp', SAFARI)
  await step('openLink', `${pageURL}?tell`)
  await pageTells('with nothing emulated', defaults)
  assert.deepEqual(await step('getDeviceEmulation'), NOTHING)

  // One at a time, on the page already open.
  const set: Record<string, string> = {}
  for (const [feature, value] of Object.entries(every.mediaFeatures)) {
    set[feature] = value
    assert.deepEqual(
      await step('setDeviceEmulation', { mediaFeatures: { [feature]: value } }),
      { mediaFeatures: set },
    )
    await pageTells('without a reload', { ...defaults, ...set })
  }
  const emulated = await showIOS('emulated')
  assert.notDeepEqual(emulated, first)
  const shot = path.join(
    scratch,
    simulator ? `ios-simulator-${driver}-emulated.png` : 'iphone-emulated.png',
  )
  show(`dev.screenshot() > ${path.basename(shot)}`)
  await writeFile(shot, await dev.screenshot())

  const one = await stepFails(
    'setDeviceEmulation',
    {
      timezone: 'Asia/Tokyo',
      mediaFeatures: { 'prefers-contrast': 'no-preference' },
    },
    'UNSUPPORTED',
  )
  assert.match(one, /cannot emulate timezone;/)
  const all = await stepFails(
    'setDeviceEmulation',
    { ...everyKey, media: 'print' },
    'UNSUPPORTED',
  )
  for (const key of ['timezone', 'locale', 'media', 'touch', 'safeAreaInsets'])
    assert.ok(all.includes(key), `${key} is not named`)
  assert.match(all, /forced-colors/)
  assert.deepEqual(await step('getDeviceEmulation'), every)
  assert.deepEqual(await showIOS('after the refusals'), emulated)

  const motionReset = without(every.mediaFeatures, 'prefers-reduced-motion')
  assert.deepEqual(
    await step('resetDeviceEmulation', { keys: ['prefers-reduced-motion'] }),
    { mediaFeatures: motionReset },
  )
  await pageTells('with reduced motion reset', {
    ...(motionReset as Reading),
    'prefers-reduced-motion': 'no-preference',
  })
  await step('setDarkMode', false)
  await step('assertLightMode')
  await pageTells('after setDarkMode false', { 'prefers-color-scheme': 'light' })
  await step('toggleDarkMode')
  await step('assertDarkMode')
  await pageTells('after toggleDarkMode', { 'prefers-color-scheme': 'dark' })
  assert.deepEqual(await step('getDeviceEmulation'), {
    mediaFeatures: { ...motionReset, 'prefers-color-scheme': 'dark' },
  })
  assert.deepEqual(await step('resetDeviceEmulation'), NOTHING)
  await pageTells('reset', defaults)
  assert.deepEqual(await showIOS('reset'), first)

  await step('setDeviceEmulation', every)
  await step('toggleDarkMode')
  assert.notDeepEqual(await showIOS('emulated again'), first)
  await detachSession()
  assert.deepEqual(await showIOS('after the session'), first)

  // A local run: no daemon, no session.
  const flow = path.join(scratch, 'local-run-ios.yaml')
  await writeFile(
    flow,
    `appId: ${SAFARI}
---
- setDeviceEmulation:
    mediaFeatures:
      prefers-contrast: more
- toggleDarkMode
- extendedWaitUntil:
    visible: a text no screen shows
    timeout: 8000
`,
  )
  await localRunFails(flow, async () => {
    const now = await readIOS()
    return ['true', 'enabled'].includes(String(now.increaseContrast)) &&
      now.userInterfaceStyle === scheme
      ? `contrast ${String(now.increaseContrast)}, ${String(now.userInterfaceStyle)}`
      : undefined
  })
  assert.deepEqual(await showIOS('after the local run'), first)
}

const iosScenarios: Record<string, () => Promise<void>> = {
  E7: emulateIOS,
  E8: emulateIOS,
}

// --- main --------------------------------------------------------------------

const surfaces: Record<string, Record<string, () => Promise<void>>> = {
  browser: browserScenarios,
  android: androidScenarios,
  ios: iosScenarios,
}

async function main(): Promise<void> {
  const scenarios = surfaces[surface]
  if (scenarios === undefined)
    throw new Error(`--surface ${Object.keys(surfaces).join('|')} is required`)
  for (const id of only ?? [])
    if (scenarios[id] === undefined) throw new Error(`no scenario ${id}`)
  if (device === '') throw new Error('--device <id> is required')
  if (surface === 'ios') {
    simulator = await isSimulator()
    delete iosScenarios[simulator ? 'E8' : 'E7']
  }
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
