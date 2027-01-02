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
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { after, before, describe, it } from 'mocha'
import { cluster, type Cluster } from '../test/cluster.js'

// Replies are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const SERIAL = 'STUB-1'
const NAME = 'Stub phone'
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
    const phone = path.join(root, 'phone')
    writePhone(phone)
    // A node hands its engine only the variables it knows, PATH among them,
    // so this adb gives the stub its own.
    const stubBin = path.join(root, 'bin')
    mkdirSync(stubBin)
    writeFileSync(
      path.join(stubBin, 'adb'),
      `#!/bin/sh\nexport STUB_PHONE='${phone}' STUB_SERIAL='${SERIAL}' PATH='${path.join(STUB, 'bin')}':"$PATH"\nexec '${path.join(STUB, 'bin', 'adb')}' "$@"\n`,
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
          MASON_ENGINE_DISCOVERY: `only:${SERIAL}`,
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

  /** A fresh Chrome of 1280×860 on the master, signed in as its administrator. */
  const signedIn = async (name: string): Promise<Browser> => {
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
      ['username', 'paul'],
      ['password', 'Correct-Horse-9'],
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
})
