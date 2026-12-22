// Image validation end to end: assertScreenshot's regions compared across two
// physical phones of one model and OS version, and assertWithAI comparing a
// phone's screen with a reference image, through this repository's
// JavaScript client (npm/maestro-d) and a local daemon on the phones' host
// (a hub strips AI keys from an attach it forwards).
//
// The script stands alone, as the other scripts here do: Node strips its
// types (Node 22.18 or later runs a .ts file as is). Build the binary into
// the branch's own install and the client first:
//
//   make install-home INSTALL_DIR=$HOME/.maestro-d-<branch> && (cd npm/maestro-d && npm install && npm run build)
//
//   MAESTRO_D_BIN=<branch install>/bin/maestro-d MAESTRO_D_HOME=<branch install>/run \
//   MAESTRO_D_DEVICE_A=<udid> MAESTRO_D_DEVICE_B=<udid of the same model and OS> \
//   [MAESTRO_D_TEAM_ID=<WebDriverAgent signing team, required for a physical iPhone>] \
//   [MAESTRO_D=<daemon name, default imageValidation-e2e>] \
//   [MAESTRO_D_APP=<app id, default com.apple.Preferences on iOS, com.android.settings on Android>] \
//   [MAESTRO_D_SCREEN=<text to tap from the app's first screen, default General on iOS, Accessibility on Android>] \
//   [MAESTRO_D_STATUS_BAR_HEIGHT=<status bar height in image pixels, default 7% of the image height>] \
//   [MAESTRO_D_TOGGLE_PATH=<comma-separated texts to tap from the screen to reach a toggle, default Keyboards on iOS, Color & motion on Android>] \
//   [MAESTRO_D_TOGGLE=<toggle label, default Auto-Capitalization on iOS, Dark theme on Android>] \
//   [MAESTRO_D_AI_KEYS_FILE=<mode 0600 {anthropicKey, jevKey?}, required for A1-A3>] \
//   [MAESTRO_D_ARTIFACT_DIR=<where images go, default a temp dir>] \
//     node e2e/imageValidation.e2e.ts [--only R1,R2,A1,A2,A3]
//
// The platform comes from the devices; the app and screen defaults follow it.
// The screen must look the same on both phones below the status bar: Android's
// Display screen shows each phone's own brightness and always-on setting, so
// Android defaults to Accessibility. On an OEM build whose Settings labels
// differ, set MAESTRO_D_SCREEN.
//
// Every reference is a settled frame: the script deletes the reference, then
// runs assertScreenshot on phone A, whose missing reference makes the step
// store its settled capture (BASELINE_CREATED). The step sets captureOut so its
// outcome, and so its code, is returned.
//
// R1 opens the same screen on both phones, makes B's status bar differ from
// A's (on Android SystemUI's demo mode on B, left again after the run; on iOS
// turn a Focus mode, Low Power Mode or Airplane Mode on on B by hand before
// the run), writes A's
// settled frame as the reference, waits for the next minute so the clocks
// differ, then on B compares with the status bar excluded at 99.9%: it must
// pass, totalPixels must be W×H less the box and appliedRegions.exclude the
// box. R2 runs the same comparison on B with no regions at 99.9%: it must fail
// with more than 0.1% of the pixels differing and a diff written.
//
// A1, on A, stores the toggle's screen's settled frame as
// settings-reference.png (the same baseline step), then runs assertWithAI
// with that reference and a $0.25 budget: the verdict must be pass, the first
// escalation Jev skipped as unsupported at no cost, and costUsd above 0. A2
// flips the toggle and runs the same step: the verdict must be fail or unsure,
// never pass; the toggle is flipped back. A3 runs assertNoDefectsWithAI with a
// $0.25 budget: it must succeed with Jev asked first (a reason other than
// unsupported). The keys go to A's attach only, from MAESTRO_D_AI_KEYS_FILE.
//
// Every action is printed as a `$ ` line followed by what it returned, so the
// output is the scenario's log. The script exits 1 when any scenario failed.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import './cloneRoot.mjs'

const run = promisify(execFile)
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function required(key: string): string {
  const v = process.env[key]
  if (v == null || v === '') throw new Error(`${key} is required`)
  return v
}
function optional(key: string): string | undefined {
  const v = process.env[key]
  return v == null || v === '' ? undefined : v
}

const bin = required('MAESTRO_D_BIN')
const home = required('MAESTRO_D_HOME')
const deviceA = required('MAESTRO_D_DEVICE_A')
const deviceB = required('MAESTRO_D_DEVICE_B')
const teamId = optional('MAESTRO_D_TEAM_ID')
const daemonName = optional('MAESTRO_D') ?? 'imageValidation-e2e'
const clientRoot = optional('MAESTRO_D_CLIENT_ROOT') ?? path.join(repoRoot, 'npm', 'maestro-d')
const onlyArg = process.argv.indexOf('--only')
const only = onlyArg > 0 ? new Set(process.argv[onlyArg + 1].split(',').map(s => s.trim())) : null

const started = Date.now()
function say(line: string): void {
  console.log(`+${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s ${line}`)
}
function show(cmd: string): void {
  console.log(`$ ${cmd}`)
}
async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms))
}

interface Device {
  id: string
  [command: string]: any // eslint-disable-line @typescript-eslint/no-explicit-any
}
interface Client {
  MaestroD: {
    connect: (opts: { name?: string; bin?: string }) => Promise<any> // eslint-disable-line @typescript-eslint/no-explicit-any
  }
}
interface Box { x: number; y: number; width: number; height: number }
interface AIEscalation { model: string; verdict?: string; reason?: string; costUsd: number }
interface AIResult { verdict: string; model: string; escalations: AIEscalation[]; observed: string; costUsd: number }
interface Outcome {
  code?: string
  matchPercentage: number
  differingPixels: number
  totalPixels: number
  diffPath?: string
  capturePath?: string
  appliedRegions?: { include: Box[]; exclude: Box[] }
}

let maestro: any // eslint-disable-line @typescript-eslint/no-explicit-any
let platform = ''
let a: Device
let b: Device

function printResult(v: unknown): void {
  if (v == null) return
  const data = (v as { data?: unknown }).data
  console.log(`  ${JSON.stringify(data ?? v).slice(0, 600)}`)
}

async function call<T>(label: string, body: () => Promise<T>): Promise<T> {
  show(label)
  const v = await body()
  printResult(v)
  return v
}

/** Runs a step that must fail, and returns the failed step's outcome. */
async function callFails(label: string, body: () => Promise<unknown>): Promise<Outcome> {
  show(label)
  try {
    await body()
  } catch (error) {
    const e = error as { code?: string; message?: string; result?: { data?: unknown } }
    console.log(`  error ${e.code ?? ''}: ${e.message ?? String(error)}`)
    console.log(`  ${JSON.stringify(e.result?.data ?? null).slice(0, 600)}`)
    assert.ok(e.result?.data != null, 'the failed step returned no outcome')
    return e.result.data as Outcome
  }
  throw new Error(`${label} succeeded; want a failure`)
}

async function sh(cmd: string, args: string[]): Promise<string> {
  show(`${cmd} ${args.join(' ')}`)
  const r = await run(cmd, args).catch((e: { stdout?: string; stderr?: string }) => ({ stdout: `${e.stdout ?? ''}${e.stderr ?? ''}` }))
  if (r.stdout.trim()) console.log(r.stdout.trimEnd())
  return r.stdout
}

/** sysui_demo_allowed on B before the run, restored after it. */
let demoAllowed: string | undefined

async function adbB(args: string[]): Promise<string> {
  return await sh('adb', ['-s', deviceB, ...args])
}

/** The PNG's pixel size, from its IHDR chunk. */
function pngSize(png: Buffer): { width: number; height: number } {
  assert.equal(png.subarray(1, 4).toString('latin1'), 'PNG', 'not a PNG')
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}

function appId(): string {
  return optional('MAESTRO_D_APP') ?? (platform === 'ios' ? 'com.apple.Preferences' : 'com.android.settings')
}
function screenText(): string {
  return optional('MAESTRO_D_SCREEN') ?? (platform === 'ios' ? 'General' : 'Accessibility')
}
function togglePath(): string[] {
  const v = optional('MAESTRO_D_TOGGLE_PATH') ?? (platform === 'ios' ? 'Keyboards' : 'Color & motion')
  return v.split(',').map(t => t.trim()).filter(t => t !== '')
}
function toggleLabel(): string {
  return optional('MAESTRO_D_TOGGLE') ?? (platform === 'ios' ? 'Auto-Capitalization' : 'Dark theme')
}

/** Opens the app's screen on a phone, from its first screen. */
async function openScreen(m: Device): Promise<void> {
  const app = appId()
  await call(`${m.id}: stopApp('${app}')`, async () => await m.stopApp(app))
  await call(`${m.id}: launchApp({appId: '${app}'})`, async () => await m.launchApp({ appId: app }))
  const text = screenText()
  await call(`${m.id}: scrollUntilVisible({element: {text: '${text}'}})`, async () =>
    await m.scrollUntilVisible({ element: { text } }))
  await call(`${m.id}: tapOn('${text}')`, async () => await m.tapOn(text))
  await call(`${m.id}: waitForAnimationToEnd()`, async () => await m.waitForAnimationToEnd())
}

/**
 * Stores A's settled frame at `name` the way a missing reference does: the
 * reference is deleted, then assertScreenshot writes its capture as the
 * baseline. captureOut makes the step return its outcome, with its code.
 */
async function settledReference(m: Device, name: string): Promise<Buffer> {
  show(`rm ${name}`)
  await rm(name, { force: true })
  const base = name.replace(/\.png$/, '')
  const result = await call(
    `${m.id}: assertScreenshot({path: '${name}', captureOut: '${base}-baseline-capture.png'})`,
    async () => await m.assertScreenshot({ path: name, captureOut: `${base}-baseline-capture.png` })
  )
  assert.equal((result.data as Outcome).code, 'BASELINE_CREATED', 'the reference was not stored as a baseline')
  return await readFile(name)
}

/** Waits until the clock has passed the next minute boundary. */
async function nextMinute(): Promise<void> {
  const now = new Date()
  const wait = (60 - now.getSeconds()) * 1000 - now.getMilliseconds() + 2000
  show(`sleep ${(wait / 1000).toFixed(1)} # until the clock shows the next minute`)
  await sleep(wait)
}

const reference = 'regions-reference.png'
let width = 0
let height = 0
let statusBar: Box = { x: 0, y: 0, width: 0, height: 0 }

const scenarios: Array<[string, () => Promise<void>]> = []
function scenario(id: string, body: () => Promise<void>): void {
  scenarios.push([id, body])
}

scenario('R1', async () => {
  await openScreen(a)
  await openScreen(b)
  if (platform === 'android') {
    // SystemUI's demo mode on B: another clock, battery level and no Wi-Fi
    // icon, so the bars differ by more than the clock's digits (a notification
    // icon alone was under 0.1% of a Pixel 6 Pro's pixels).
    demoAllowed = (await adbB(['shell', 'settings', 'get', 'global', 'sysui_demo_allowed'])).trim()
    await adbB(['shell', 'settings', 'put', 'global', 'sysui_demo_allowed', '1'])
    for (const extras of [
      ['command', 'enter'],
      ['command', 'clock', 'hhmm', '0444'],
      ['command', 'battery', 'level', '5', 'plugged', 'false'],
      ['command', 'network', 'wifi', 'hide'],
    ]) {
      const args = ['shell', 'am', 'broadcast', '-a', 'com.android.systemui.demo']
      for (let i = 0; i < extras.length; i += 2) args.push('-e', extras[i], extras[i + 1])
      await adbB(args)
    }
    await call(`${b.id}: waitForAnimationToEnd()`, async () => await b.waitForAnimationToEnd())
  } else {
    say('iOS: B\'s status bar must differ by a Focus mode, Low Power Mode or Airplane Mode turned on by hand')
  }
  const png = await settledReference(a, reference)
  ;({ width, height } = pngSize(png))
  const barHeight = Number(optional('MAESTRO_D_STATUS_BAR_HEIGHT') ?? Math.round(height * 0.07))
  statusBar = { x: 0, y: 0, width, height: barHeight }
  say(`reference ${width}x${height} px; status bar box ${JSON.stringify(statusBar)}`)
  await nextMinute()

  const result = await call(
    `${b.id}: assertScreenshot({path: '${reference}', thresholdPercentage: 99.9, captureOut: 'regions-capture.png', regions: {exclude: [${JSON.stringify(statusBar)}]}})`,
    async () => await b.assertScreenshot({
      path: reference,
      thresholdPercentage: 99.9,
      captureOut: 'regions-capture.png',
      regions: { exclude: [statusBar] }
    })
  )
  const outcome = result.data as Outcome
  const want = width * height - statusBar.width * statusBar.height
  say(`totalPixels ${outcome.totalPixels}, W×H − box = ${width}×${height} − ${statusBar.width}×${statusBar.height} = ${want}`)
  assert.equal(outcome.totalPixels, want, 'totalPixels is not W×H less the status bar')
  assert.deepEqual(outcome.appliedRegions?.exclude, [statusBar], 'appliedRegions.exclude is not the status bar box')
  assert.ok(outcome.matchPercentage >= 99.9, `match ${outcome.matchPercentage}% is below 99.9%`)
})

scenario('R2', async () => {
  assert.ok(width > 0, 'R2 needs R1\'s reference')
  const outcome = await callFails(
    `${b.id}: assertScreenshot({path: '${reference}', thresholdPercentage: 99.9, captureOut: 'regions-unmasked-capture.png'})`,
    async () => await b.assertScreenshot({ path: reference, thresholdPercentage: 99.9, captureOut: 'regions-unmasked-capture.png' })
  )
  const limit = width * height * 0.001
  say(`differingPixels ${outcome.differingPixels} of ${outcome.totalPixels}; 0.1% of W×H is ${limit.toFixed(0)}`)
  assert.equal(outcome.totalPixels, width * height, 'an unmasked comparison counts every pixel')
  assert.ok(outcome.differingPixels > limit, 'the status bar alone does not differ by more than 0.1%')
  assert.ok(outcome.diffPath != null && outcome.diffPath !== '', 'no diff was written')
  const diff = await stat(outcome.diffPath)
  say(`diff ${outcome.diffPath} (${diff.size} bytes)`)
})

const settingsReference = 'settings-reference.png'
const sameScreen = 'the same Settings rows in the same order and with the same toggle states'
let toggleScreenReady = false
let toggleFlipped = false

/** Taps the toggle on A (on iOS its switch, whose name is the label). */
async function flipToggle(): Promise<void> {
  const label = toggleLabel()
  if (platform === 'ios') {
    await call(`${a.id}: tapOn({id: '${label}'})`, async () => await a.tapOn({ id: label }))
  } else {
    await call(`${a.id}: tapOn('${label}')`, async () => await a.tapOn(label))
  }
  await call(`${a.id}: waitForAnimationToEnd()`, async () => await a.waitForAnimationToEnd())
  toggleFlipped = !toggleFlipped
}

/** The reference comparison A1 and A2 run on A. */
async function compareWithReference(): Promise<AIResult> {
  const result = await call(
    `${a.id}: assertWithAI({assertion: '${sameScreen}', reference: '${settingsReference}', budgetUsd: 0.25})`,
    async () => await a.assertWithAI({ assertion: sameScreen, reference: settingsReference, budgetUsd: 0.25 })
  )
  const res = result.data as AIResult
  say(`verdict ${res.verdict} by ${res.model || 'none'}, costUsd ${res.costUsd}; escalations ${res.escalations.map(e => `${e.model}:${e.verdict ?? '-'}/${e.reason ?? '-'}`).join(', ')}`)
  say(`observed: ${res.observed}`)
  assert.deepEqual(res.escalations[0], { model: 'jev-1.14.0', reason: 'unsupported', costUsd: 0 }, 'Jev was not skipped as unsupported')
  assert.ok(res.costUsd > 0, 'no Claude stage was paid for')
  return res
}

scenario('A1', async () => {
  assert.ok(aiKeys, 'A1 needs MAESTRO_D_AI_KEYS_FILE')
  await openScreen(a)
  for (const text of togglePath()) {
    await call(`${a.id}: scrollUntilVisible({element: {text: '${text}'}})`, async () =>
      await a.scrollUntilVisible({ element: { text } }))
    await call(`${a.id}: tapOn('${text}')`, async () => await a.tapOn(text))
    await call(`${a.id}: waitForAnimationToEnd()`, async () => await a.waitForAnimationToEnd())
  }
  const label = toggleLabel()
  await call(`${a.id}: assertVisible('${label}')`, async () => await a.assertVisible(label))
  toggleScreenReady = true
  await settledReference(a, settingsReference)
  const res = await compareWithReference()
  assert.equal(res.verdict, 'pass', 'the same screen did not pass')
})

scenario('A2', async () => {
  assert.ok(toggleScreenReady, 'A2 needs A1\'s reference and screen')
  await flipToggle()
  try {
    const res = await compareWithReference()
    assert.notEqual(res.verdict, 'pass', 'a flipped toggle passed')
  } finally {
    await flipToggle()
  }
})

scenario('A3', async () => {
  assert.ok(aiKeys, 'A3 needs MAESTRO_D_AI_KEYS_FILE')
  const result = await call(`${a.id}: assertNoDefectsWithAI({budgetUsd: 0.25})`, async () =>
    await a.assertNoDefectsWithAI({ budgetUsd: 0.25 }))
  const res = result.data as AIResult
  say(`verdict ${res.verdict} by ${res.model || 'none'}, costUsd ${res.costUsd}; escalations ${res.escalations.map(e => `${e.model}:${e.verdict ?? '-'}/${e.reason ?? '-'}`).join(', ')}`)
  assert.equal(res.escalations[0].model, 'jev-1.14.0', 'Jev was not asked first')
  assert.notEqual(res.escalations[0].reason, 'unsupported', 'Jev was skipped without a reference')
})

/** The AI keys A's attach carries (never printed). */
let aiKeys: { anthropicKey?: string; jevKey?: string } | undefined

async function main(): Promise<void> {
  const artifacts = optional('MAESTRO_D_ARTIFACT_DIR') ?? (await mkdtemp(path.join(tmpdir(), 'image-validation-')))
  await mkdir(artifacts, { recursive: true })
  // The client sends its working directory with each call; the steps' paths
  // resolve there, so this run's images land in the artifact directory.
  process.chdir(artifacts)
  say(`daemon ${daemonName}, home ${home}, artifacts ${artifacts}`)
  process.env.MAESTRO_D_HOME = home
  // A one-shot step's relative paths resolve against the daemon's working
  // directory, and a daemon left running by an earlier run keeps that run's:
  // stop it, so the daemon this run starts works in this run's directory.
  show(`maestro-d stop --daemon ${daemonName}`)
  const stopped = await run(bin, ['stop', '--daemon', daemonName])
    .catch((e: { stdout?: string; stderr?: string }) => ({ stdout: `${e.stdout ?? ''}${e.stderr ?? ''}` }))
  console.log(`  ${stopped.stdout.trim().split('\n')[0]}`)
  const client =(await import(pathToFileURL(path.join(clientRoot, 'dist', 'esm', 'index.js')).href)) as Client
  maestro = await client.MaestroD.connect({ name: daemonName, bin })

  const list = await call('devices()', async () => await maestro.devices())
  const infoA = (list as Array<{ id: string; platform: string; model?: string; osVersion?: string }>).find(d => d.id === deviceA)
  const infoB = (list as Array<{ id: string; platform: string; model?: string; osVersion?: string }>).find(d => d.id === deviceB)
  assert.ok(infoA != null && infoB != null, 'both devices must be listed')
  assert.equal(infoA.platform, infoB.platform, 'the phones are of different platforms')
  say(`A ${deviceA}: ${infoA.model ?? '?'} ${infoA.osVersion ?? '?'}; B ${deviceB}: ${infoB.model ?? '?'} ${infoB.osVersion ?? '?'}`)
  platform = infoA.platform
  const keysFile = optional('MAESTRO_D_AI_KEYS_FILE')
  if (keysFile != null) {
    aiKeys = JSON.parse(await readFile(keysFile, 'utf8')) as { anthropicKey?: string; jevKey?: string }
    say(`AI keys for A from ${keysFile}: ${Object.keys(aiKeys).filter(k => (aiKeys as Record<string, string>)[k] !== '').join(', ')}`)
  }
  // Only the attached device's info is printed: the attach config carries
  // the AI keys.
  const attach = async (device: string, ai?: object): Promise<Device> => {
    show(`attach({device: '${device}', platform: '${platform}'${teamId == null ? '' : ', teamId'}${ai == null ? '' : ', ai'}})`)
    const d = await maestro.attach({ device, platform, ...(teamId == null ? {} : { teamId }), ...(ai == null ? {} : { ai }) }) as Device
    printResult(d.info)
    return d
  }
  a = await attach(deviceA, aiKeys)
  b = await attach(deviceB)

  let failures = 0
  try {
    for (const [id, body] of scenarios) {
      if (only && !only.has(id)) continue
      console.log(`\n=== ${id}`)
      const t0 = Date.now()
      try {
        await body()
        say(`PASS ${id} (${Date.now() - t0} ms)`)
      } catch (error) {
        failures++
        say(`FAIL ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  } finally {
    if (toggleFlipped) {
      await flipToggle().catch((error: unknown) => {
        say(`flipping the toggle back failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    if (platform === 'android' && demoAllowed != null) {
      await adbB(['shell', 'am', 'broadcast', '-a', 'com.android.systemui.demo', '-e', 'command', 'exit'])
      await adbB(demoAllowed === 'null'
        ? ['shell', 'settings', 'delete', 'global', 'sysui_demo_allowed']
        : ['shell', 'settings', 'put', 'global', 'sysui_demo_allowed', demoAllowed])
    }
    for (const d of [deviceA, deviceB]) {
      await maestro.detach(d).catch((error: unknown) => {
        say(`detach ${d} failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
  }
  say(failures === 0 ? 'all scenarios passed' : `${failures} scenario(s) failed`)
  process.exit(failures === 0 ? 0 : 1)
}

await main()
