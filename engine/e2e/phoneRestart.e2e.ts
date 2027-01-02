// A phone's restart end to end, on a real phone: a master and a worker of this
// build, each with the built mason-engine, restart one iPhone, iPad or Android
// phone through the API, as the holder of its lease, with
// `mason devices restart`, and from the Test devices page, and time each step.
// Over a stub phone src/master/phoneRestart.e2e.test.ts does the same.
//
// IT RESTARTS THE PHONE, once for each surface. Use one that nobody else uses
// and that has no passcode: lease it first from the Mason it belongs to, with
// --no-attach, and look at its passcode settings. An iPhone never says that it
// has none (engine/docs/daemon/hub.md, Passcodes), so for one each surface is
// first refused, or asks, and is then told that somebody could enter it. A
// phone that says it has a passcode is not restarted.
//
// Run it on the computer the phone is on, from the root of a checkout, with
// Node 22.18 or later, after
//
//   npm ci && make engine-build && npm run build
//   node engine/e2e/phoneRestart.e2e.ts --platform ios --device <udid> \
//     --artifacts <dir> [--surface api,cli,page] [--browser <Chrome>]
//
// Android phones may be on another computer whose adb server answers on
// 127.0.0.1:5037 here, as through
// `ssh -N -R 127.0.0.1:5037:127.0.0.1:5037 <here>` from there. An adb client
// restarts a server of another version, so the script asks the server for its
// version first and stops when the adb on PATH has another.
//
// Everything it starts listens on loopback, writes to a temporary directory
// that it removes, and sees no other phone. It has no Apple team, so it signs
// and installs nothing, and an iPhone's preparation is skipped. It attaches no
// phone, restarts none by itself, and stops if its engine wants to restart
// CoreDevice. The page needs --browser, and an FFmpeg with libx264 on PATH for
// its recording, <platform>-page-restart.mp4.
//
// It prints each command as `$ <command>` with its answer, without the phone's
// id, and exits 1 at the first failed check.
import './cloneRoot.mjs'
// This process's own temporary directory: a worker clears the system's.
import '../../lib/test/fixtureRoots.test.js'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { hostname } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'
import { pinnedFetch } from '../../lib/node/pinnedFetch.js'
import { cluster, isolatedEngineEnv } from '../../lib/test/cluster.js'
import { eventually, phoneRow, signIn } from '../../lib/test/phonePage.test.js'

const { values } = parseArgs({
  options: {
    platform: { type: 'string' },
    device: { type: 'string' },
    artifacts: { type: 'string' },
    surface: { type: 'string', default: 'api,cli,page' },
    browser: { type: 'string' },
  },
})
const platform = values.platform ?? ''
if (platform !== 'ios' && platform !== 'android') throw new Error('--platform must be ios or android')
if (!values.device || !values.artifacts) throw new Error('--device and --artifacts are required')
const phone = values.device
const artifacts = path.resolve(values.artifacts)
const surfaces = values.surface.split(',')
for (const surface of surfaces) if (!['api', 'cli', 'page'].includes(surface)) throw new Error(`no surface ${surface}`)
const chrome = values.browser
if (surfaces.includes('page') && chrome == null) throw new Error('the page needs --browser')

const NAME = 'Test phone'
/** What the three waits of a restart and a little more come to. */
const LONGEST_SEC = 14 * 60
const DEVICES = '/api/v2/test-devices'
const bin = path.resolve('dist/engine/bin')
const root = mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'phone-'))
mkdirSync(artifacts, { recursive: true })

// Answers are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const started = Date.now()
const shown = (text: string): string =>
  text
    .replaceAll(phone, '<phone>')
    .replaceAll(root, '<dir>')
    .replaceAll(hostname(), '<host>')
    .replaceAll(hostname().split('.')[0], '<host>')
    .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<lease>')
function say(text: string): void {
  const at = ((Date.now() - started) / 1000).toFixed(1).padStart(7)
  for (const line of shown(text).trimEnd().split('\n')) console.log(`+${at}s ${line}`)
}

async function freePort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as net.AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** The version of the adb server on 127.0.0.1:5037, asked without an adb client. */
async function serverVersion(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const socket = net.connect(5037, '127.0.0.1', () => socket.write('000Chost:version'))
    let answer = ''
    socket.setTimeout(10_000, () => socket.destroy(new Error('the adb server does not answer')))
    socket.on('error', reject)
    socket.on('data', (data) => (answer += data))
    socket.on('close', () => {
      const version = /^OKAY0004([0-9a-f]{4})$/.exec(answer)
      if (version == null) reject(new Error(`the adb server answered ${JSON.stringify(answer)}`))
      else resolve(parseInt(version[1], 16))
    })
  })
}

if (platform === 'android') {
  const server = await serverVersion()
  const text = execFileSync('adb', ['version'], { encoding: 'utf8' })
  const client = Number(/version 1\.0\.(\d+)/.exec(text)?.[1])
  say(`the adb server has version ${server}, the adb here ${client}`)
  assert.equal(client, server, 'an adb of another version would restart the server')
}
/** The phone's boot, which every restart changes; "" for an iPhone, which has no such answer. */
const bootId = (): string =>
  platform === 'ios' ? '' : execFileSync('adb', ['-s', phone, 'shell', 'cat /proc/sys/kernel/random/boot_id'], { encoding: 'utf8' }).trim()

const binary = path.join(bin, 'mason-engine')
const home = path.join(root, 'cluster')
const c = await cluster(home, {
  workers: [{ name: 'bench', meshPort: await freePort() }],
  // The master's engine sees no device at all.
  master: {
    meshPort: await freePort(),
    engine: {
      binary,
      home: path.join(home, 'master-daemon'),
      env: { ...isolatedEngineEnv(home, 'master'), MASON_ENGINE_DISCOVERY: 'mock', MAESTRO_D_MOCK_DEVICES: '' },
    },
  },
  engine: { binary, env: { ...process.env, MASON_ENGINE_DISCOVERY: `only:${phone}`, MAESTRO_D_MOCK_DEVICES: '' } },
})
const engines = execFileSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' })
  .split('\n')
  .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
  .filter((match) => match != null && Number(match[2]) === process.pid && path.basename(match[3].trim()) === 'mason-engine')
  .map((match) => Number(match![1]))

const origin = c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:').replace(/\/$/, '')
const deviceOf = async (): Promise<Json> =>
  (await c.api('GET', `${DEVICES}/devices`)).json.devices?.find((d: Json) => d.id.startsWith(`${phone}@`))
/** The phone as listed, after a check that nothing wants to restart CoreDevice. */
async function listed(): Promise<Json> {
  const device = await deviceOf()
  const reset = device?.prep?.recovery?.coreDeviceReset
  assert.equal(reset, undefined, `the engine wants to restart CoreDevice: ${JSON.stringify(reset)}`)
  return device
}
const state = (d: Json): string =>
  JSON.stringify({ state: d.state, ready: d.ready, available: d.available, passcode: d.passcode, prep: d.prep })

interface Call {
  status: number
  json: Json
}
/** One request as the administrator, with a lease, printed with its answer. */
async function call(method: string, route: string, body?: unknown, lease?: string): Promise<Call> {
  const response = await pinnedFetch(
    origin + route,
    {
      method,
      headers: {
        Authorization: `Bearer ${c.admin}`,
        'Content-Type': 'application/json',
        ...(lease == null ? {} : { 'X-Maestro-Lease': lease }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    c.master.identity.pin,
  )
  const json = JSON.parse(await response.text())
  say(`$ ${method} ${route}${body === undefined ? '' : ` ${JSON.stringify(body)}`}`)
  say(`${response.status} ${JSON.stringify(json.error ?? { state: json.device?.state, prep: json.device?.prep, restart: json.restart })}`)
  return { status: response.status, json }
}

interface Ended {
  restart: Json
  /** Seconds from the request to each step, and to the end as `over`. */
  times: Record<string, number>
}
/** Follows the phone's restart that began at `from` to its end. */
async function follow(route: string, from: number): Promise<Ended> {
  const times: Record<string, number> = {}
  let looked = Date.now()
  for (;;) {
    const restart = (await c.api('GET', route)).json?.restart
    const now = Number(((Date.now() - from) / 1000).toFixed(1))
    // The one before this surface's is not it.
    if (restart != null && Date.parse(restart.lastAt) >= Math.floor(from / 1000) * 1000) {
      for (const step of restart.seen ?? [])
        if (times[step] == null) {
          times[step] = now
          say(`${step} after ${now} s`)
        }
      if (restart.running === false) {
        times.over = now
        say(`over after ${now} s: ${JSON.stringify(restart)}`)
        return { restart, times }
      }
    }
    assert(now < LONGEST_SEC, 'the restart has no end')
    if (Date.now() - looked > 10_000) {
      await listed()
      looked = Date.now()
    }
    await delay(250)
  }
}

/** Runs the built mason on the master, printing each line as it comes. */
async function mason(...args: string[]): Promise<{ code: number; out: string }> {
  const config = path.join(root, 'cli.json')
  const target = { url: origin, pin: c.master.web!.certificate!.pin, key: c.admin, node: 'master' }
  writeFileSync(config, JSON.stringify({ version: 1, defaults: {}, targets: { lab: target } }), { mode: 0o600 })
  say(`$ mason ${args.join(' ')}`)
  const child = spawn(path.join(bin, 'mason'), args, {
    env: { PATH: process.env.PATH, HOME: root, MASON_CONFIG: config },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (data: string) => {
      out += data
      say(data)
    })
  const code = await new Promise<number>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (status) => resolve(status ?? -1))
  })
  say(`exit ${code}`)
  return { code, out }
}

const summary: string[] = []
async function run(): Promise<void> {
  const bench = c.fingerprint('bench')
  await c.until(() => c.master.master!.nodeDevices.view(bench).discovered.some((d) => d.id === phone), 60_000, 'the phone on the worker')
  const put = await c.api('PUT', `/api/v2/nodes/${encodeURIComponent(bench)}/devices/${encodeURIComponent(phone)}`, { name: NAME, autoRestart: false })
  assert.equal(put.status, 200, put.text)
  await eventually(240, 'the phone is ready and free, its passcode read', async () => {
    const device = await listed()
    return device?.available === true && device.prep?.state === 'ready' && (platform === 'ios' || device.passcode != null)
  })
  const first = await listed()
  const id: string = first.id
  say(`$ GET ${DEVICES}/devices`)
  say(state(first))
  const passcode: string = first.passcode ?? 'unknown'
  assert.notEqual(passcode, 'set', 'the phone has a passcode')
  if (platform === 'android') assert.equal(passcode, 'none')
  const asks = passcode !== 'none'
  const route = `${DEVICES}/devices/${encodeURIComponent(id)}/restart`
  // Without an Apple team an iPhone is not prepared.
  const seen = platform === 'ios' ? ['sent', 'left', 'returned'] : ['sent', 'left', 'returned', 'prepared']

  /** Checks how a restart ended, and that the phone is ready again. */
  const check = async (surface: string, boot: string, { restart, times }: Ended): Promise<void> => {
    assert.equal(restart.outcome, 'ok', JSON.stringify(restart))
    assert.equal(restart.by, 'person')
    assert.deepEqual(restart.seen, seen)
    if (platform === 'ios') assert.match(restart.reason, /Apple team/)
    await eventually(60, 'the phone is listed ready', async () => {
      const device = await listed()
      return device?.ready === true && device.prep?.state === 'ready'
    })
    say(state(await listed()))
    if (platform === 'android') {
      assert.notEqual(bootId(), boot)
      say('its boot_id is a new one')
    }
    summary.push(`${surface}: ok; ${Object.entries(times).map(([step, at]) => `${step} ${at} s`).join(', ')}`)
  }

  if (surfaces.includes('api')) {
    say('== the API, as the holder of the phone’s lease')
    const boot = bootId()
    const leased = await call('POST', `${DEVICES}/leases`, { device: id, ttlSec: 1800 })
    assert.equal(leased.status, 200)
    const lease: string = leased.json.lease.id
    const before = (await listed()).lease
    if (asks) {
      const refused = await call('POST', route, {}, lease)
      assert.equal(refused.status, 400)
      assert.equal(refused.json.error.details.passcode, passcode)
    }
    const from = Date.now()
    const begun = await call('POST', route, asks ? { allowPasscode: true } : {}, lease)
    assert.equal(begun.status, 200)
    await check('API', boot, await follow(route, from))
    assert.deepEqual((await listed()).lease, before)
    say('the lease is the one from before')
    assert.equal((await call('DELETE', `${DEVICES}/leases/${encodeURIComponent(lease)}`)).status, 200)
  }

  if (surfaces.includes('cli')) {
    say('== the command line, while nobody has the phone')
    const boot = bootId()
    const args = ['devices', 'restart', id, '--target', 'lab']
    if (asks) {
      const refused = await mason(...args)
      assert.equal(refused.code, 2)
      assert.match(refused.out, /may have a passcode/)
      args.push('--allow-passcode')
    }
    const from = Date.now()
    const [ran, ended] = await Promise.all([mason(...args), follow(route, from)])
    assert.equal(ran.code, 0)
    assert.match(ran.out, platform === 'ios' ? /is back; / : /is ready again/)
    await check('command line', boot, ended)
  }

  if (surfaces.includes('page')) {
    say('== the page, as a manager')
    const boot = bootId()
    const b = await signIn({
      ...{ name: 'phone-page', bin, root, artifacts, chrome: chrome! },
      url: c.master.web!.url,
      pin: c.master.web!.certificate!.pin,
      ...{ username: 'paul', password: 'Correct-Horse-9' },
    })
    try {
      const { row, action, ...ui } = phoneRow(phone, NAME, say)
      await b.command('openBrowser', `${origin}/test-devices`)
      await b.until(action('restart'), 'Restart on an idle phone')
      // The recording shows neither the phone's serial and address nor this computer's name.
      await b.command(
        'evalBrowserScript',
        "const sheet = new CSSStyleSheet(); sheet.replaceSync('.m-testdevices__identity code, .m-testdevices__address, [data-device] td:nth-child(3) { visibility: hidden }'); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; return 'hidden'",
      )
      await b.command('startRecording', 'phone-restart')
      await ui.asks(b, asks ? `${NAME} may have a passcode. After the restart somebody may have to enter it on the phone.` : `${NAME} restarts and is back in a few minutes.`)
      const from = Date.now()
      await ui.confirms(b)
      const ended = follow(route, from)
      await ui.says(b, 'Preparing — restarting the phone')
      await b.until(`${action('restart')} == null && ${action('lease')} == null`, 'neither Restart nor Lease meanwhile')
      await check('page', boot, await ended)
      await b.until(`${action('restart')} && !${row}.textContent.includes('Preparing')`, 'the phone is free again')
      say(`the row: ${/seen:([^]*?):end/.exec(await b.command('evalBrowserScript', `return 'seen:' + [...${row}.querySelectorAll('td, .m-testdevices__prep')].slice(1).map((e) => e.textContent).join(' | ').replaceAll(/\\d+(\\.\\d+){3}/g, '<address>') + ':end'`, '--json'))?.[1]}`)
      await delay(1_000)
      await b.stopRecording('phone-restart', `${platform}-page-restart.mp4`)
      // The page leases a phone once its address is known. Without an Apple
      // team an iPhone's never is. An Android phone that was prepared before it
      // had joined its Wi-Fi again is asked once more after 5 minutes.
      if (platform === 'android') {
        await eventually(330, 'the phone’s address', async () => (await listed())?.address != null)
        await b.command('openBrowser', `${origin}/test-devices`)
        await b.until(action('lease'), 'Lease')
        say(`the page offers Lease ${((Date.now() - from) / 1000).toFixed(1)} s after the restart was asked for`)
      }
    } finally {
      await b.close()
    }
  }
}

let failed: unknown
try {
  await run()
} catch (error) {
  failed = error
  say(`FAIL ${error instanceof Error ? error.stack : String(error)}`)
  const log = path.join(home, 'bench-daemon', 'hub', 'run', 'daemon.log')
  const tail = await promisify(execFile)('tail', ['-n', '60', log]).catch(() => undefined)
  if (tail != null) say(tail.stdout)
}
await c.close()
const alive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}
await eventually(30, 'the engines have ended', async () => !engines.some(alive))
say(`the master, the worker and their engines have ended`)
for (const line of summary) say(line)
say(failed == null ? 'PASS' : 'FAIL')
process.exit(failed == null ? 0 : 1)
