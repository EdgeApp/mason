// Restarting a phone through every real piece at once: a master and a
// worker, each with the built mason-engine, over a stub Android phone, and
// the page in Chrome through the built mason CLI's browser driver. Skipped
// unless MASON_PHONE_RESTART_E2E=1; it needs `make engine-build`,
// `npm run build`, MASON_ARTIFACTS, where each case writes its proof, and
// MASON_BROWSER_BIN, Chrome. MASON_CAPTURE is the suffix of the "page
// capture" case's files. Run it compiled, from lib/:
//
//   MASON_PHONE_RESTART_E2E=1 MASON_CAPTURE=after MASON_ARTIFACTS=<dir> \
//     MASON_BROWSER_BIN=<chrome> npx mocha \
//     --require=./lib/test/fixtureRoots.test.js --timeout 900000 \
//     lib/master/phoneRestart.e2e.test.js
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { after, before, describe, it } from 'mocha'
import { clientPasswordHash } from '../auth/passwordKdf.js'
import {
  clientParameters,
  DEFAULT_PASSWORD_COSTS,
} from '../auth/passwordProtocol.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { localOperator } from './roles.js'

// Replies are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const SERIAL = 'STUB-1'
const NAME = 'Stub phone'
/** A device that adb lists only while the stub phone has the file "emulator". */
const EMULATOR = 'emulator-5554'
const PASSWORD = 'Correct-Horse-9'
/** The stub adb and the outputs of a phone on one Wi-Fi link. */
const STUB = path.resolve('engine/pkg/hubd/testdata/wifi-address')
const WIFI = 'one link on wlan1'

/** A port nothing listens on: both engines' mesh listeners are on this computer. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** Writes what the stub phone answers: its addresses, routes and Wi-Fi status. */
function writePhone(dir: string): void {
  const { cases } = JSON.parse(
    readFileSync(path.join(STUB, 'cases.json'), 'utf8'),
  ) as { cases: Json[] }
  const found = cases.find((entry) => entry.name === WIFI)
  assert(found != null, `no case "${WIFI}"`)
  mkdirSync(dir, { recursive: true })
  for (const file of ['addr', 'routes', 'status'])
    writeFileSync(path.join(dir, file), found[file].join('\n') + '\n')
  for (const [link, mac] of Object.entries(found.macs))
    writeFileSync(path.join(dir, `mac-${link}`), `${mac as string}\n`)
}

describe('Restart a phone, full stack', function () {
  this.timeout(900_000)
  const enabled = process.env.MASON_PHONE_RESTART_E2E === '1'
  const bin = path.resolve('dist/engine/bin')
  let root: string
  /** What the stub phone answers from, and what the adb before it reads. */
  let phone: string
  let artifacts: string
  let c: Cluster

  before(async function () {
    if (!enabled) this.skip()
    for (const file of ['mason-engine', 'mason'])
      if (!existsSync(path.join(bin, file)))
        throw new Error(`Not built: ${path.join(bin, file)}`)
    if (!process.env.MASON_ARTIFACTS)
      throw new Error('MASON_ARTIFACTS names no directory')
    artifacts = process.env.MASON_ARTIFACTS
    mkdirSync(artifacts, { recursive: true })
    root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'phone-'),
    )
    phone = path.join(root, 'phone')
    writePhone(phone)
    // A node hands its engine only the variables it knows, PATH among them,
    // so this adb gives the stub its own. It refuses a reboot while the phone
    // has the file "refuse", and lists the emulator with the file "emulator".
    const stubBin = path.join(root, 'bin')
    mkdirSync(stubBin)
    writeFileSync(
      path.join(stubBin, 'adb'),
      `#!/bin/sh\nexport STUB_PHONE='${phone}' STUB_SERIAL='${SERIAL}' PATH='${path.join(STUB, 'bin')}':"$PATH"
case "$*" in
*reboot) if [ -e "$STUB_PHONE/refuse" ]; then echo 'reboot: refused' >&2; exit 1; fi ;;
devices*) '${path.join(STUB, 'bin', 'adb')}' "$@" || exit 1
  if [ -e "$STUB_PHONE/emulator" ]; then echo '${EMULATOR} device product:stub model:Emulator device:stub transport_id:2'; fi
  exit 0 ;;
esac
exec '${path.join(STUB, 'bin', 'adb')}' "$@"
`,
      { mode: 0o755 },
    )
    c = await cluster(path.join(root, 'cluster'), {
      workers: [{ name: 'bench', meshPort: await freePort() }],
      master: { meshPort: await freePort() },
      engine: {
        binary: path.join(bin, 'mason-engine'),
        env: {
          ...process.env,
          PATH: `${stubBin}:${process.env.PATH}`,
          ANDROID_HOME: '',
          ANDROID_SDK_ROOT: '',
          MASON_ENGINE_DISCOVERY: `only:${SERIAL},${EMULATOR}`,
          MAESTRO_D_MOCK_DEVICES: '',
          MAESTRO_D_BROWSER_START_PROBE: 'off',
          MAESTRO_D_CODE_SIGN_CLONE_ROOT: path.join(root, 'clones'),
        },
      },
    })
    const master = c.master.master!
    const bench = c.fingerprint('bench')
    await c.until(
      (): boolean => master.nodeDevices.view(bench).discovered.length === 1,
      30_000,
      'the worker’s phone',
    )
    const put = await c.api(
      'PUT',
      `/api/v2/nodes/${encodeURIComponent(bench)}/devices/${SERIAL}`,
      { name: NAME },
    )
    assert.equal(put.status, 200, put.text)
    await eventually(60, 'the phone is listed ready and free', async () => {
      const { status, json } = await c.api(
        'GET',
        '/api/v2/test-devices/devices',
      )
      const device = json?.devices?.find((entry: Json) =>
        entry.id.startsWith(`${SERIAL}@`),
      )
      return status === 200 && device?.available === true
    })
  })
  after(async () => {
    await c?.close()
  })

  /** Waits until `check` holds. */
  const eventually = async (
    limitSec: number,
    label: string,
    check: () => Promise<boolean>,
  ): Promise<void> => {
    const from = Date.now()
    while (!(await check())) {
      if (Date.now() - from > limitSec * 1000)
        throw new Error(`Not within ${limitSec} s: ${label}`)
      await delay(250)
    }
  }

  interface Browser {
    /** Runs one of the browser's commands, as `mason device <id> <command>`. */
    command: (...args: string[]) => Promise<string>
    /** Waits until an expression of the page is true. */
    until: (condition: string, label: string) => Promise<void>
    /** The whole window, once nothing on it moves. */
    shot: (file: string) => Promise<void>
    close: () => Promise<void>
  }

  /** A fresh Chrome of 1280×860 on the master, signed in, as its administrator when nobody is named. */
  const signedIn = async (
    name: string,
    username = 'paul',
  ): Promise<Browser> => {
    const origin = c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
    const pin = c.master.web!.certificate!.pin.replace(/^sha256\/\//, '')
    const chrome = process.env.MASON_BROWSER_BIN
    assert(chrome, 'MASON_BROWSER_BIN names no browser')
    const wrapper = path.join(root, `${name}-chrome`)
    writeFileSync(
      wrapper,
      `#!/bin/sh\nexec '${chrome}' --ignore-certificate-errors-spki-list='${pin}' "$@"\n`,
      { mode: 0o700 },
    )
    const home = path.join(root, `${name}-home`)
    mkdirSync(home, { recursive: true })
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !/^(MASON|MAESTRO)_/.test(key),
        ),
      ),
      HOME: home,
      MAESTRO_D_CODE_SIGN_CLONE_ROOT: path.join(root, 'clones'),
    }
    const mason = async (...args: string[]): Promise<string> =>
      (
        await promisify(execFile)(path.join(bin, 'mason'), args, {
          env,
          // A recording is written to the reports of the directory it runs in.
          cwd: home,
          timeout: 120_000,
        })
      ).stdout
    const command = async (...args: string[]): Promise<string> =>
      await mason('device', name, ...args, '-n', name)
    const until: Browser['until'] = async (condition, label) => {
      let answer = ''
      try {
        await eventually(30, label, async () => {
          try {
            answer = await command(
              'evalBrowserScript',
              `return (${condition}) ? 'page-yes' : 'page-no: ' + location.href + ' ' + document.fonts.status + ' ' + document.getAnimations().map((a) => (a.animationName ?? a.transitionProperty) + ' ' + a.playState)`,
              '--json',
            )
          } catch (error) {
            // A navigation can land mid-command; the page is asked again.
            answer = String(error)
            if (!/navigat|execution context|find context/i.test(answer))
              throw error
          }
          return answer.includes('page-yes')
        })
      } catch (error) {
        const shown = path.join(artifacts, 'page-capture-failed.png')
        await command('get', 'screenshot', '-o', shown).catch(() => '')
        throw new Error(`${(error as Error).message}; the page: ${answer}`)
      }
    }
    await mason(
      ...['daemon', 'attach', '-n', name, '--device', name],
      ...['--platform', 'web', '--browser', wrapper],
      ...['--window-size', '1280x860', '--artifacts', 'none'],
      ...['--url', origin],
    )
    await command('openBrowser', `${origin}/sign-in`)
    await until("document.querySelector('#sign-in-username')", 'the form')
    for (const [field, text] of [
      ['username', username],
      ['password', PASSWORD],
    ] as const) {
      await command('tapOn', '--css', `#sign-in-${field}`)
      await command('inputText', text)
    }
    await command(
      ...['tapOn', '--css', 'form[name="sign-in"] button[type="submit"]'],
    )
    await until("location.pathname !== '/sign-in'", 'signed in')
    return {
      command,
      until,
      shot: async (file): Promise<void> => {
        await until(
          // A scroll-driven animation always runs, and so does an endless one.
          `document.fonts.status === 'loaded' && !document.getAnimations().some((a) => a.playState === 'running' && a.timeline === document.timeline && a.effect?.getComputedTiming().endTime !== Infinity)`,
          'the page is still',
        )
        const taken = path.join(root, file)
        await command('get', 'screenshot', '-o', taken)
        copyFileSync(taken, path.join(artifacts, file))
      },
      close: async (): Promise<void> => {
        await mason('daemon', 'stop', '-n', name)
      },
    }
  }

  /** The address of a page of the master. */
  const page = (suffix: string): string =>
    c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:').replace(/\/$/, '') +
    suffix

  it('autoRestart turned off reaches the worker’s config.json, and turned on again leaves it', async function () {
    const bench = c.fingerprint('bench')
    const config = path.join(c.root, 'bench-daemon', 'config.json')
    const entry = (): Json =>
      JSON.parse(readFileSync(config, 'utf8')).hubDevices.find(
        (device: Json) => device.id === SERIAL,
      )
    const device = `/api/v2/nodes/${encodeURIComponent(bench)}/devices/${SERIAL}`
    const seen: Json[] = []
    for (const autoRestart of [false, true]) {
      const put = await c.api('PUT', device, { name: NAME, autoRestart })
      assert.equal(put.status, 200, put.text)
      await eventually(30, `autoRestart ${autoRestart} applied`, async () => {
        const view = c.master.master!.nodeDevices.view(bench)
        return (
          !view.pending &&
          view.applied?.error == null &&
          'autoRestart' in entry() === !autoRestart
        )
      })
      assert.deepEqual(
        entry(),
        autoRestart
          ? { id: SERIAL, name: NAME }
          : { id: SERIAL, name: NAME, autoRestart: false },
      )
      // The engine, whose parse is strict, took the file: it lists the phone.
      const { json } = await c.api('GET', '/api/v2/test-devices/devices')
      assert(json.devices.some((d: Json) => d.id.startsWith(`${SERIAL}@`)))
      seen.push({ autoRestart, config: entry() })
    }
    writeFileSync(
      path.join(artifacts, 'auto-restart-config.json'),
      JSON.stringify(seen, null, 2),
    )
  })

  it('page capture: the row of an idle, ready phone, and its device editor', async function () {
    const suffix = process.env.MASON_CAPTURE
    if (!suffix) this.skip()
    const b = await signedIn('capture')
    try {
      await b.command('openBrowser', page('/test-devices'))
      const row = `document.querySelector('[data-device^="${SERIAL}@"]')`
      await b.until(
        `${row}?.textContent.includes('${NAME}') && ${row}.querySelector('[data-action="lease"]')`,
        'the phone’s row with its actions',
      )
      await b.shot(`devices-row-${suffix}.png`)

      await b.command('openBrowser', page('/test-devices?tab=nodes'))
      const line = 'button[aria-label="Edit bench"]'
      await b.until(`document.querySelector('${line}')`, 'the node’s line')
      await b.command('tapOn', '--css', line)
      const option = `li[role="option"][data-device="${SERIAL}"]`
      await b.until(`document.querySelector('${option}')`, 'the node’s phone')
      await b.command('tapOn', '--css', option)
      const panel = `.m-testdevices__panel[data-device="${SERIAL}"]`
      await b.until(`document.querySelector('${panel}')`, 'the phone’s fields')
      await b.shot(`device-editor-${suffix}.png`)
    } finally {
      await b.close()
    }
  })

  it('E8 restarts a phone from the page, as a manager and as its lease’s holder, and turns Mason’s own restarts off and on', async () => {
    const lines: string[] = []
    const note = (line: string): number => lines.push(line)
    const row = `document.querySelector('[data-device^="${SERIAL}@"]')`
    const alert = 'document.querySelector(\'dialog[open][role="alertdialog"]\')'
    const has = (file: string, there: boolean): void => {
      if (there) writeFileSync(path.join(phone, file), '')
      else rmSync(path.join(phone, file), { force: true })
    }
    const reboots = (): number =>
      existsSync(path.join(phone, 'reboots'))
        ? readFileSync(path.join(phone, 'reboots'), 'utf8').trim().split('\n')
            .length
        : 0
    const listed = async (): Promise<Json> =>
      (await c.api('GET', '/api/v2/test-devices/devices')).json.devices.find(
        (device: Json) => device.id.startsWith(`${SERIAL}@`),
      )
    let pressed = 0
    /** Taps the element an expression of the page names, once it is there. */
    const press = async (
      b: Browser,
      element: string,
      label: string,
    ): Promise<void> => {
      await b.until(element, label)
      const mark = `e8-${++pressed}`
      await b.command(
        'evalBrowserScript',
        `(${element}).setAttribute('data-e8', '${mark}'); return 'marked'`,
      )
      // The command line reads a selector that begins with "[" as a list.
      await b.command('tapOn', '--css', `html [data-e8="${mark}"]`)
    }
    const action = (name: string): string =>
      `${row}?.querySelector('[data-action="${name}"]')`
    const confirm = `${alert}?.querySelector('.m-alert__actions .m-btn:last-child')`
    /** Opens the confirmation of a restart and checks what it says. */
    const asks = async (b: Browser, message: string): Promise<void> => {
      await press(b, action('restart'), 'Restart')
      await b.until(
        `${alert}?.querySelector('h2').textContent === ${JSON.stringify(`Restart ${NAME}?`)} && ${alert}.querySelector('p').textContent === ${JSON.stringify(message)}`,
        `the confirmation: ${message}`,
      )
      note(`asked: ${message}`)
    }
    const confirms = async (b: Browser): Promise<void> => {
      await press(b, confirm, 'the confirmation’s Restart')
      await b.until(
        `${alert} == null && document.body.textContent.includes('Restarting ${NAME}')`,
        'the toast, the confirmation closed',
      )
    }
    const says = async (b: Browser, text: string): Promise<void> => {
      await b.until(
        `${row}?.textContent.includes(${JSON.stringify(text)})`,
        text,
      )
      note(`the row: ${text}`)
    }
    /** Reads a number of the page in each of its frames until `read` is called, which fails unless it moved through values between its first and last. */
    const moving = async (
      b: Browser,
      what: string,
      value: string,
    ): Promise<() => Promise<void>> => {
      await b.command(
        'evalBrowserScript',
        `const seen = (window.e8seen = []); const step = () => { if (window.e8seen !== seen) return; const v = Math.round((${value}) * 100) / 100; if (seen.at(-1) !== v) seen.push(v); requestAnimationFrame(step) }; step(); return 'sampling'`,
      )
      return async () => {
        // The last frames of the motion.
        await delay(700)
        const answer = await b.command(
          'evalBrowserScript',
          "const seen = window.e8seen; window.e8seen = null; return 'seen:' + seen.join(' ') + ';'",
          '--json',
        )
        const seen = /seen:([^;]*);/.exec(answer)![1]!.split(' ').map(Number)
        note(`${what}: ${seen.join(' ')}`)
        const [first, last] = [seen[0]!, seen.at(-1)!]
        const between = seen.filter(
          (v) => v > Math.min(first, last) && v < Math.max(first, last),
        )
        assert(first !== last, `${what} did not change: ${seen.join(' ')}`)
        assert(between.length > 0, `${what} snapped: ${seen.join(' ')}`)
      }
    }
    const height = (element: string): string =>
      `${element}?.closest('.m-grow').getBoundingClientRect().height ?? 0`
    const LINE = `${row}?.querySelector('[data-recovery]')`
    /** The phone goes away and comes back. */
    const comesBack = async (b: Browser, before: number): Promise<void> => {
      await says(b, 'Preparing — restarting the phone')
      await eventually(60, 'the phone reboots', () =>
        Promise.resolve(
          reboots() === before + 1 && existsSync(path.join(phone, 'state')),
        ),
      )
      // Away for some looks of the engine at adb's list, every second.
      await delay(3_000)
      has('state', false)
      has('booting', false)
    }

    const parameters = clientParameters('ab'.repeat(16), DEFAULT_PASSWORD_COSTS)
    await c.master.master!.people.create(localOperator, {
      name: 'Dev Developer',
      username: 'dev',
      role: 'developer',
      password: {
        clientHash: await clientPasswordHash(PASSWORD, parameters),
        clientParameters: parameters,
      },
    })
    const bench = encodeURIComponent(c.fingerprint('bench'))
    await eventually(90, 'the phone’s passcode is read', async () => {
      const device = await listed()
      return device?.available === true && device.passcode === 'none'
    })
    const manager = await signedIn('manager')
    const holder = await signedIn('holder', 'dev')
    try {
      await manager.command('openBrowser', page('/test-devices'))
      await manager.until(action('restart'), 'Restart on an idle phone')
      await manager.command('startRecording', 'page-restart')

      // Cancelled: nothing is sent.
      const NONE = `${NAME} restarts and is back in a few minutes.`
      await asks(manager, NONE)
      await press(
        manager,
        `${alert}?.querySelector('.m-alert__actions .m-btn')`,
        'Cancel',
      )
      await manager.until(`${alert} == null`, 'the confirmation closed')
      assert.equal((await listed()).prep.state, 'ready')
      assert.equal(reboots(), 0)

      // A restart that the phone refuses: the line grows in.
      has('refuse', true)
      await asks(manager, NONE)
      let moved = await moving(manager, 'the line’s height', height(LINE))
      await confirms(manager)
      await says(manager, 'Restarted by hand just now, did not help')
      await moved()
      await says(manager, 'Not ready: ')
      assert.equal(reboots(), 0)

      // One that works: the line collapses as it begins.
      has('refuse', false)
      await asks(manager, NONE)
      moved = await moving(manager, 'the line’s height', height(LINE))
      await confirms(manager)
      await manager.until(`${LINE} == null`, 'the line gone')
      await moved()
      await says(manager, 'Preparing — restarting the phone')
      await manager.until(
        `${action('restart')} == null && ${row}.querySelectorAll('td')[3].textContent.includes('Preparing')`,
        'Current lease says Preparing, and no Restart',
      )
      await comesBack(manager, 0)
      await manager.until(
        `${action('restart')} && ${action('lease')}`,
        'the phone is free again',
      )

      // The holder's words, and the lease kept.
      await holder.command('openBrowser', page('/test-devices'))
      await press(holder, action('lease'), 'Lease')
      await press(
        holder,
        'document.querySelector(\'dialog[open] button[type="submit"]\')',
        'the sheet’s Lease',
      )
      await holder.until(action('release'), 'the lease')
      const lease = (await listed()).lease
      await manager.until(
        `${action('end')} && ${action('restart')} == null`,
        'a manager ends another’s lease and restarts nothing',
      )
      await asks(holder, `${NONE} Your lease stays; open sessions close.`)
      await confirms(holder)
      await holder.until(
        `${action('release')} && ${action('restart')} == null`,
        'the lease shown, and no Restart',
      )
      await comesBack(holder, 1)
      await holder.until(action('restart'), 'Restart again')
      assert.deepEqual((await listed()).lease, lease)

      // A PIN set on the phone meanwhile is read once it is free.
      writeFileSync(path.join(phone, 'credential'), 'PIN\n')
      await press(holder, action('release'), 'Release')
      await eventually(
        120,
        'the PIN is read',
        async () => (await listed())?.passcode === 'set',
      )
      await manager.command('openBrowser', page('/test-devices'))
      await asks(
        manager,
        `${NAME} has a passcode. After the restart somebody must enter it on the phone.`,
      )
      await manager.until(
        `${confirm}.classList.contains('m-btn--danger-filled')`,
        'a red Restart',
      )
      await manager.shot('restart-confirm-passcode.png')
      await confirms(manager)
      await comesBack(manager, 2)
      await eventually(
        90,
        'the phone waits for its PIN',
        async () => (await listed())?.prep?.step === 'unlock',
      )
      await says(manager, 'result unknown')
      has('locked', false)
      await eventually(
        60,
        'the phone is unlocked',
        async () => (await listed())?.available === true,
      )
      await manager.until(
        `${LINE} == null && ${action('lease')}`,
        'the line gone, the phone free',
      )

      // The editor's checkbox, off and on, saved and loaded again.
      const config = path.join(c.root, 'bench-daemon', 'config.json')
      const entry = (): Json =>
        JSON.parse(readFileSync(config, 'utf8')).hubDevices.find(
          (device: Json) => device.id === SERIAL,
        )
      const panel = (id: string): string =>
        `document.querySelector('.m-testdevices__panel[data-device="${id}"]')`
      const box = (id: string): string =>
        `${panel(id)}?.querySelector('input[type="checkbox"]')`
      const save =
        "[...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent.endsWith('Save'))"
      const saves = async (): Promise<void> => {
        await press(manager, save, 'Save')
        await manager.until(
          `${save}?.disabled && ${save}.getAttribute('aria-busy') == null`,
          'saved',
        )
      }
      const edits = async (id: string): Promise<void> => {
        await manager.command('openBrowser', page('/test-devices?tab=nodes'))
        await press(
          manager,
          'document.querySelector(\'button[aria-label="Edit bench"]\')',
          'the node’s line',
        )
        await press(
          manager,
          `document.querySelector('li[role="option"][data-device="${id}"]')`,
          id,
        )
        await manager.until(panel(id), 'its fields')
      }
      for (const on of [false, true]) {
        await edits(SERIAL)
        await manager.until(
          `${box(SERIAL)}?.checked === ${!on}`,
          `it loads ${on ? 'off' : 'on'}`,
        )
        const tick = await moving(
          manager,
          `the tick, turned ${on ? 'on' : 'off'}`,
          `getComputedStyle(${box(SERIAL)}, '::after').opacity`,
        )
        await press(manager, box(SERIAL), 'the checkbox')
        await tick()
        await saves()
        await eventually(30, 'the worker has it', () =>
          Promise.resolve('autoRestart' in entry() === !on),
        )
        note(`config.json: ${JSON.stringify(entry())}`)
      }
      await edits(SERIAL)
      await manager.until(`${box(SERIAL)}?.checked === true`, 'it loads on')

      // A shared device that is not found may be a phone; found as an
      // emulator it is none, and not found again it may be one.
      const shared = await c.api(
        'PUT',
        `/api/v2/nodes/${bench}/devices/${EMULATOR}`,
        { name: 'Spare' },
      )
      assert.equal(shared.status, 200, shared.text)
      const found = (): boolean =>
        c.master
          .master!.nodeDevices.view(c.fingerprint('bench'))
          .discovered.some((device) => device.id === EMULATOR)
      await edits(EMULATOR)
      for (const there of [true, false]) {
        await manager.until(
          `(${box(EMULATOR)} != null) === ${there}`,
          `the checkbox ${there ? 'shown' : 'gone'}`,
        )
        has('emulator', there)
        await c.until(
          () => found() === there,
          60_000,
          `the emulator ${there ? 'found' : 'gone'}`,
        )
        const field = await moving(
          manager,
          `the field’s height, ${there ? 'leaving' : 'joining'}`,
          `[...${panel(EMULATOR)}.querySelectorAll('.m-grow')].at(-1).getBoundingClientRect().height`,
        )
        // A save reads the node again.
        await press(
          manager,
          `${panel(EMULATOR)}?.querySelector('input')`,
          'Name',
        )
        await manager.command('inputText', 'r')
        await saves()
        await manager.until(
          `(${box(EMULATOR)} != null) === ${!there}`,
          `the checkbox ${there ? 'gone' : 'shown'}`,
        )
        await field()
      }
      await manager.command('stopRecording')
      const recording = readdirSync(root, { recursive: true })
        .map(String)
        .find((file) => path.basename(file) === 'page-restart.mp4')
      assert(recording != null, `no recording under ${root}`)
      copyFileSync(
        path.join(root, recording),
        path.join(artifacts, 'page-restart.mp4'),
      )
    } finally {
      writeFileSync(path.join(artifacts, 'page-restart.log'), lines.join('\n'))
      await manager.close()
      await holder.close()
    }
  })
})
