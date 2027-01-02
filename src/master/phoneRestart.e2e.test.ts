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
  existsSync,
  mkdirSync,
  mkdtempSync,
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
import { pinnedFetch } from '../node/pinnedFetch.js'
import { cluster, type Cluster, type WorkerSpec } from '../test/cluster.js'
import {
  eventually,
  phoneRow,
  signIn,
  type Browser,
  type PhoneRow,
} from '../test/phonePage.test.js'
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
  let worker: WorkerSpec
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
    // A node hands its engine no variable that shortens its waits either: this
    // one starts it with that of the file "scale", once there is one.
    const engine = path.join(root, 'mason-engine')
    writeFileSync(
      engine,
      `#!/bin/sh
if [ -e '${root}/scale' ]; then export MAESTRO_D_TEST_RECOVERY_SCALE="$(cat '${root}/scale')"; fi
exec '${path.join(bin, 'mason-engine')}' "$@"
`,
      { mode: 0o755 },
    )
    worker = { name: 'bench', meshPort: await freePort() }
    c = await cluster(path.join(root, 'cluster'), {
      workers: [worker],
      master: { meshPort: await freePort() },
      engine: {
        binary: engine,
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

  /** A fresh Chrome on the master, signed in, as its administrator when nobody is named. */
  const signedIn = async (
    name: string,
    username = 'paul',
  ): Promise<Browser> => {
    const chrome = process.env.MASON_BROWSER_BIN
    assert(chrome, 'MASON_BROWSER_BIN names no browser')
    return await signIn({
      name,
      ...{ bin, chrome, root, artifacts, username, password: PASSWORD },
      url: c.master.web!.url,
      pin: c.master.web!.certificate!.pin,
    })
  }

  /** The address of a page of the master. */
  const page = (suffix: string): string =>
    c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:').replace(/\/$/, '') +
    suffix

  /** Makes or removes one of the files the stub phone answers from. */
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

  /** The phone's entry in the configuration of the worker's engine. */
  const entry = (): Json =>
    JSON.parse(
      readFileSync(path.join(c.root, 'bench-daemon', 'config.json'), 'utf8'),
    ).hubDevices.find((device: Json) => device.id === SERIAL)
  /** A device's fields in the editor of its node, and the checkbox of Mason's own restarts. */
  const panel = (id: string): string =>
    `document.querySelector('.m-testdevices__panel[data-device="${id}"]')`
  const box = (id: string): string =>
    `${panel(id)}?.querySelector('input[type="checkbox"]')`
  /** Opens a device in the editor, and saves it there. */
  const editor = (
    b: Browser,
    press: PhoneRow['press'],
  ): { edits: (id: string) => Promise<void>; saves: () => Promise<void> } => {
    const save =
      "[...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent.endsWith('Save'))"
    return {
      edits: async (id): Promise<void> => {
        await b.command('openBrowser', page('/test-devices?tab=nodes'))
        await press(
          b,
          'document.querySelector(\'button[aria-label="Edit bench"]\')',
          'the node’s line',
        )
        await press(
          b,
          `document.querySelector('li[role="option"][data-device="${id}"]')`,
          id,
        )
        await b.until(panel(id), 'its fields')
      },
      saves: async (): Promise<void> => {
        await press(b, save, 'Save')
        await b.until(
          `${save}?.disabled && ${save}.getAttribute('aria-busy') == null`,
          'saved',
        )
      },
    }
  }

  it('autoRestart turned off reaches the worker’s config.json, and turned on again leaves it', async function () {
    const bench = c.fingerprint('bench')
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
    const { row, action, LINE, alert, confirm, press, ...ui } = phoneRow(
      SERIAL,
      NAME,
      note,
    )
    const { asks, confirms, says, moving, height } = ui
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
      await says(
        manager,
        'Needs a hand: no restart command reaches it; force-restart it by hand',
      )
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
      const { edits, saves } = editor(manager, press)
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
      await manager.stopRecording('page-restart', 'page-restart.mp4')
    } finally {
      writeFileSync(path.join(artifacts, 'page-restart.log'), lines.join('\n'))
      await manager.close()
      await holder.close()
    }
  })

  it('E11 restarts a phone for its holder and from the command line, and Mason restarts one itself unless the page’s checkbox is off', async () => {
    const lines: string[] = []
    const note = (line: string): number => lines.push(line)
    const { LINE, press, says, moving, height, action } = phoneRow(
      SERIAL,
      NAME,
      note,
    )
    const since = new Date().toISOString()
    const id = (await listed()).id as string
    const devices = '/api/v2/test-devices'
    const restartPath = `${devices}/devices/${encodeURIComponent(id)}/restart`
    interface Key {
      name: string
      token: string
      lease?: string
    }
    const keyFor = async (role: string): Promise<Key> => {
      const made = await c.api('POST', '/api/v2/keys', { name: role, role })
      assert.equal(made.status, 201, made.text)
      return { name: role, token: made.json.token }
    }
    /** One request with a key and its lease, noted with its answer. */
    const send = async (
      key: Key,
      method: string,
      route: string,
      body?: Json,
    ): Promise<{ status: number; json: Json }> => {
      const response = await pinnedFetch(
        page(route),
        {
          method,
          headers: {
            Authorization: `Bearer ${key.token}`,
            'Content-Type': 'application/json',
            ...(key.lease == null ? {} : { 'X-Maestro-Lease': key.lease }),
          },
          ...(body == null ? {} : { body: JSON.stringify(body) }),
        },
        c.master.identity.pin,
      )
      const json = JSON.parse(await response.text()) as Json
      note(
        `$ ${key.name}: ${method} ${route}${body == null ? '' : ` ${JSON.stringify(body)}`}\n${response.status} ${JSON.stringify(json.error ?? json.restart ?? {})}`,
      )
      return { status: response.status, json }
    }
    /** Waits for the end of the phone's restart. */
    const ended = async (): Promise<Json> => {
      let restart: Json
      await eventually(90, 'the restart’s end', async () => {
        restart = (await c.api('GET', restartPath)).json?.restart
        return restart?.running === false
      })
      note(`ended: ${JSON.stringify(restart)}`)
      return restart
    }
    /** The phone goes at its next reboot and is back 3 s later. */
    const returns = async (before: number): Promise<void> => {
      await eventually(60, 'the phone reboots', () =>
        Promise.resolve(
          reboots() === before + 1 && existsSync(path.join(phone, 'state')),
        ),
      )
      await delay(3_000)
      has('state', false)
      has('booting', false)
    }
    /** A lease has the engine read the passcode again. */
    const readsPasscode = async (key: Key, want: string): Promise<void> => {
      const leased = await send(key, 'POST', `${devices}/leases`, {
        device: id,
        ttlSec: 600,
      })
      assert.equal(leased.status, 200)
      const lease = leased.json.lease.id as string
      const released = await send(
        { ...key, lease },
        'DELETE',
        `${devices}/leases/${encodeURIComponent(lease)}`,
      )
      assert.equal(released.status, 200)
      await eventually(120, `the passcode is read as ${want}`, async () => {
        const device = await listed()
        return device?.available === true && device.passcode === want
      })
    }

    for (const file of ['credential', 'locked', 'booting', 'state', 'refuse'])
      has(file, false)
    const [developer, manager, tester] = [
      await keyFor('developer'),
      await keyFor('manager'),
      await keyFor('tester'),
    ]
    if ((await listed()).available !== true)
      await c.api(
        'POST',
        `${devices}/devices/${encodeURIComponent(id)}/prepare`,
        {},
      )
    await eventually(
      120,
      'the phone is free',
      async () => (await listed())?.available === true,
    )
    await readsPasscode(developer, 'none')

    // The holder's restart, and who may not.
    const leased = await send(developer, 'POST', `${devices}/leases`, {
      device: id,
      ttlSec: 1200,
    })
    assert.equal(leased.status, 200)
    const lease = (await listed()).lease
    let before = reboots()
    assert.equal((await send(tester, 'POST', restartPath, {})).status, 403)
    const other = await send(manager, 'POST', restartPath, {})
    assert.deepEqual(
      [other.status, other.json.error.code, other.json.error.details.heldBy],
      [409, 'DEVICE_IN_USE', 'lease'],
    )
    assert.equal(reboots(), before)
    developer.lease = leased.json.lease.id
    const started = await send(developer, 'POST', restartPath, {})
    assert.equal(started.status, 200)
    assert.equal(started.json.device.state, 'restarting')
    const during = await send(manager, 'POST', restartPath, {})
    assert.equal(during.status, 409)
    await returns(before)
    let end = await ended()
    assert.deepEqual(
      [end.outcome, end.by, end.seen],
      ['ok', 'person', ['sent', 'left', 'returned', 'prepared']],
    )
    assert.deepEqual((await listed()).lease, lease)
    const released = await send(
      developer,
      'DELETE',
      `${devices}/leases/${encodeURIComponent(developer.lease!)}`,
    )
    assert.equal(released.status, 200)
    delete developer.lease

    // The command line: refused for a PIN, and to ready without one.
    const cli = path.join(root, 'cli.json')
    writeFileSync(
      cli,
      JSON.stringify({
        version: 1,
        defaults: {},
        targets: {
          lab: {
            url: page(''),
            pin: c.master.web!.certificate!.pin,
            key: manager.token,
            node: 'master',
          },
        },
      }),
      { mode: 0o600 },
    )
    const mason = async (
      ...args: string[]
    ): Promise<{ code: number; out: string }> => {
      const home = path.join(root, 'cli-home')
      mkdirSync(home, { recursive: true })
      const ran = await promisify(execFile)(path.join(bin, 'mason'), args, {
        env: { PATH: process.env.PATH, HOME: home, MASON_CONFIG: cli },
        timeout: 240_000,
      }).then(
        ({ stdout, stderr }) => ({ code: 0, out: stdout + stderr }),
        (error) => ({
          code: error.code as number,
          out: `${error.stdout}${error.stderr}`,
        }),
      )
      note(`$ mason ${args.join(' ')}\n${ran.out.trimEnd()}\nexit ${ran.code}`)
      return ran
    }
    const restart = ['devices', 'restart', id, '--target', 'lab']
    writeFileSync(path.join(phone, 'credential'), 'PIN\n')
    await readsPasscode(developer, 'set')
    before = reboots()
    const refused = await mason(...restart)
    assert.equal(refused.code, 2, refused.out)
    assert.match(refused.out, /has a passcode; after a restart somebody must/)
    assert.equal(reboots(), before)
    has('credential', false)
    await readsPasscode(developer, 'none')
    const [ran] = await Promise.all([mason(...restart), returns(before)])
    assert.equal(ran.code, 0, ran.out)
    assert.match(ran.out, /prepared\n.* is ready again\n/)

    // From here the engine's waits for a phone that does not answer are short.
    writeFileSync(path.join(root, 'scale'), '300')
    await c.stopWorker('bench')
    await c.startWorker(worker)
    await eventually(60, 'the phone is listed again', async () => {
      const device = await listed()
      return device?.available === true && device.passcode === 'none'
    })
    const watcher = await signedIn('watcher')
    const editing = await signedIn('editing')
    try {
      const { edits, saves } = editor(editing, press)
      const turns = async (on: boolean): Promise<void> => {
        await edits(SERIAL)
        await editing.until(`${box(SERIAL)}?.checked === ${!on}`, 'it loads')
        await press(editing, box(SERIAL), 'the checkbox')
        await saves()
        await eventually(30, 'the worker has it', () =>
          Promise.resolve('autoRestart' in entry() === !on),
        )
        note(`config.json: ${JSON.stringify(entry())}`)
      }
      const needsHand = async (message: string): Promise<void> => {
        await eventually(
          90,
          `it needs a hand: ${message}`,
          async () => (await listed())?.prep?.needsHand?.message === message,
        )
        await says(watcher, `Needs a hand: ${message}`)
      }
      const ready = async (): Promise<void> => {
        await eventually(
          90,
          'the phone is ready',
          async () => (await listed())?.available === true,
        )
        await watcher.until(
          `${LINE} == null && ${action('lease')}`,
          'the line gone, the phone free',
        )
      }
      await watcher.command('openBrowser', page('/test-devices'))
      await watcher.until(action('lease'), 'the phone is free')

      // Its shell hangs and no command restarts it: Mason tries, and says so.
      before = reboots()
      let moved = await moving(watcher, 'the line’s height', height(LINE))
      has('refuses', true)
      has('hangs', true)
      await needsHand('no restart command reaches it; force-restart it by hand')
      await says(watcher, 'Restarted by Mason just now, did not help')
      await moved()
      assert.equal(reboots(), before)
      await watcher.shot('needs-a-hand.png')

      // It answers again: the line collapses.
      moved = await moving(watcher, 'the line’s height', height(LINE))
      has('hangs', false)
      await ready()
      await moved()

      // Once its tries are forgotten nothing but the checkbox keeps Mason
      // from restarting it.
      await eventually(
        60,
        'the tries are forgotten',
        async () =>
          ((await listed())?.prep?.recovery?.restart?.count ?? 0) === 0,
      )
      has('refuses', false)
      await turns(false)
      has('hangs', true)
      await needsHand(
        'it does not answer, and Mason does not restart it by itself (automatic restarts are off for it)',
      )
      await delay(10_000)
      assert.equal(reboots(), before)
      await turns(true)
      await eventually(90, 'Mason restarts it', () =>
        Promise.resolve(reboots() === before + 1),
      )
      await says(watcher, 'Preparing — restarting the phone')
      await returns(before)
      end = await ended()
      assert.deepEqual(
        [end.outcome, end.by, end.seen],
        ['ok', 'mason', ['sent', 'left', 'returned', 'prepared']],
      )
      await ready()
      assert.equal(reboots(), before + 1)
    } finally {
      await watcher.close()
      await editing.close()
      writeFileSync(
        path.join(artifacts, 'restart-cluster.log'),
        lines.join('\n') + '\n',
      )
    }

    // Every restart, refusal and try of Mason's is in the command log.
    const want = ['mason failed', 'mason ok', 'ok', 'ok']
    want.push('refused', 'refused', 'refused')
    let records: string[] = []
    await eventually(30, 'the command log', async () => {
      const { json } = await c.api(
        'GET',
        `/api/v2/logs/device-commands?device=${encodeURIComponent(id)}&kind=command&since=${encodeURIComponent(since)}&limit=100`,
      )
      records = (json.records as Json[])
        .filter((record) => record.name === 'restartDevice')
        .map((record) =>
          record.principal === 'mason'
            ? `mason ${record.result}`
            : record.result,
        )
        .sort()
      return records.length >= want.length
    })
    writeFileSync(
      path.join(artifacts, 'restart-cluster.log'),
      `${lines.join('\n')}\nthe command log: ${records.join(', ')}\n`,
    )
    assert.deepEqual(records, want)
  })
})
