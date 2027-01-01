// The Topology page in a real browser, on a real master: Chrome driven by
// Mason's web driver, as src/master/uiAcceptance.test.ts is, with its
// environment. Skipped unless MASON_WEB_E2E=1. Every machine, device and
// person in it is made up, and each scenario writes the screenshots and
// recordings that prove it into MASON_ARTIFACTS.
//
// Motion is judged by the page's own clock, slowed to a tenth from here, so
// that a machine that draws few frames still shows each move's way.
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { clientPasswordHash } from '../auth/passwordKdf.js'
import {
  clientParameters,
  DEFAULT_PASSWORD_COSTS,
} from '../auth/passwordProtocol.js'
import { NODE_MONITOR } from '../node/nodeMonitor.js'
import { startNode, type RunningNode } from '../node/serve.js'
import { cluster, type Cluster } from '../test/cluster.js'
import {
  fakeEngineBinary,
  sendFakeFrontEvent,
  setFakeFrontListing,
} from '../test/fakeEngine.js'
import { quietMac } from '../test/fakeMac.js'
import {
  connectMason,
  type MasonDaemon as Daemon,
} from '../test/masonBrowser.js'
import { TestCloud } from '../test/testerRig.js'
import {
  browser as openBrowser,
  collectFrames,
  fill,
  holds,
  joinRecordings,
  keepRecording,
  masterSignIn,
  pause,
  press,
  startFrames,
  trust,
  value,
  type Browser,
} from '../test/uiBrowser.test.js'
import { version } from '../version.js'
import { localOperator } from './roles.js'
import type { Master } from './runtime.js'

// Replies and frames are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

/** Gives this computer a made-up name, which every node started here says is its own; the answer puts the real one back. */
const named = (name: string): (() => void) => {
  const { hostname } = os
  os.hostname = (): string => name
  syncBuiltinESMExports()
  return (): void => {
    os.hostname = hostname
    syncBuiltinESMExports()
  }
}

const PASSWORD = 'Correct-Horse-9'
/** The first administrator, whose browsers the pictures show. */
const ADMIN = 'ada'
const MAP = "document.querySelector('.m-topology__canvas')"
const HOUR = 3_600_000

/** An object's button. */
const object = (id: string): string =>
  `document.querySelector('[data-object=${JSON.stringify(id)}]')`
/** Every object's and tray's place on the map, as its style says it, and how much it shows. */
const PLACES = `
  const frame = {}
  for (const e of document.querySelectorAll('[data-object], [data-tray]')) {
    const [, x, y] = /translate\\((-?[\\d.e-]+)px, (-?[\\d.e-]+)px\\)/.exec(e.style.transform) ?? []
    frame[e.dataset.object ?? e.dataset.tray] = [Number(x), Number(y), Number(e.style.opacity)]
  }
  return frame`
/** The middle of an object's picture, in the window. */
const middle = async (
  b: Browser,
  id: string,
): Promise<{ x: number; y: number }> =>
  JSON.parse(
    await value(
      b,
      `(() => { const r = ${object(id)}.querySelector('.m-topology__plate').getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }) })()`,
    ),
  ) as { x: number; y: number }

/** Slows the page's clock to a tenth, for its own frames and moves. */
const slow = async (b: Browser): Promise<void> => {
  await b.script(`
    if (window.masonClock != null) return
    const real = performance.now.bind(performance)
    const from = real()
    window.masonClock = real
    performance.now = () => from + (real() - from) / 10`)
}
const fullSpeed = async (b: Browser): Promise<void> => {
  await b.script(`
    if (window.masonClock == null) return
    performance.now = window.masonClock
    delete window.masonClock`)
  await pause(500)
}

/** The frames of what `act` starts, on the slowed clock: \`ms\` of the page's own time. */
const slowed = async (
  b: Browser,
  act: () => Promise<void>,
  read = PLACES,
  ms = 800,
): Promise<Json[]> => {
  await slow(b)
  await startFrames(b, read, ms)
  await act()
  const frames = await collectFrames(b)
  await fullSpeed(b)
  return frames
}

/** An object's coordinate went from its first place to its last, further each time, through places between, and never past it. */
function travels(frames: Json[], id: string, axis: 0 | 1 | 2): void {
  const series = frames
    .map((frame) => frame[id]?.[axis] as number | undefined)
    .filter((at): at is number => at != null && Number.isFinite(at))
  assert(series.length > 2, `${id} is drawn in ${series.length} frames`)
  const from = series[0]!
  const to = series.at(-1)!
  const span = to - from
  assert(Math.abs(span) > 0.05, `${id} moves: ${series.join(' ')}`)
  const share = series.map((at) => (at - from) / span)
  assert(
    share.some((part) => part > 0.02 && part < 0.98),
    `${id} is seen between its places: ${share.join(' ')}`,
  )
  for (const [n, part] of share.entries()) {
    assert(part >= -0.001 && part <= 1.001, `${id} never goes past: ${part}`)
    assert(n === 0 || part >= share[n - 1]! - 0.001, `${id} goes on`)
  }
}

/** Everything on the map is whole in what the panes, the banners and the note leave of the window, and nothing lies over anything else, nor on a phone under the map's buttons. */
const tidy = async (b: Browser, what: string): Promise<void> => {
  const wrong = JSON.parse(
    await value(
      b,
      `(() => {
        const map = ${MAP}.getBoundingClientRect()
        const edge = (css, side, none) => document.querySelector(css)?.getBoundingClientRect()[side] ?? none
        const top = Math.max(edge('.m-banners', 'bottom', map.top), edge('.m-topology__reaches:not([inert])', 'bottom', map.top))
        const left = edge('.m-sidepane--left[data-open]', 'right', map.left)
        const right = edge('.m-sidepane--right[data-open]', 'left', map.right)
        const all = [...document.querySelectorAll('[data-object]')].map((e) => [e.dataset.object, e.getBoundingClientRect()])
        const wrong = []
        for (const [id, r] of all) {
          if (r.left < left || r.top < top || r.right > right || r.bottom > map.bottom) wrong.push(id + ' is out of view')
          for (const [other, o] of all)
            if (id < other && r.left < o.right - 0.5 && o.left < r.right - 0.5 && r.top < o.bottom - 0.5 && o.top < r.bottom - 0.5) wrong.push(id + ' lies over ' + other)
        }
        const tools = document.querySelector('.m-topology__tools').getBoundingClientRect()
        for (const [id, r] of innerWidth < 744 ? all : [])
          if (r.left < tools.right && r.bottom > tools.top) wrong.push(id + ' lies under the buttons')
        if (all.length < 1) wrong.push('nothing is drawn')
        if (document.documentElement.scrollWidth > innerWidth) wrong.push('the page scrolls sideways')
        return JSON.stringify(wrong)
      })()`,
    ),
  ) as string[]
  assert.deepEqual(wrong, [], what)
}

const poolSetting = (name: string, more: Json = {}): Json => ({
  name,
  type: 'linux',
  account: 'example-cloud',
  region: 'nyc3',
  size: 's-1vcpu-2gb',
  image: 'ubuntu-24-04-x64',
  labels: ['tester', 'builder'],
  maxNodes: 9,
  ...more,
})

describe('The Topology page in a real browser', function () {
  this.timeout(600_000)
  const enabled = process.env.MASON_WEB_E2E === '1'
  const {
    MASON_TEST_ROOT: parent,
    MASON_ARTIFACTS: artifacts,
    MASON_BROWSER_BIN: browserBin,
    MASON_DAEMON: daemonName,
    MASON_CLIENT_ROOT: clientRoot,
  } = process.env
  let daemon: Daemon
  let wrapper: string
  let root: string
  let unnamed = (): void => undefined
  const open: Array<() => Promise<void>> = []

  before(async function () {
    if (!enabled) return this.skip()
    assert(parent && artifacts && browserBin && daemonName && clientRoot)
    unnamed = named('example-master')
    root = mkdtempSync(path.join(realpathSync(parent), 'topology-ui-'))
    wrapper = path.join(root, 'browser')
    daemon = await connectMason({
      root: clientRoot,
      name: daemonName,
      bin: process.env.MASON_BIN,
    })
  })
  after(async () => {
    for (const close of open.reverse()) await close().catch(() => undefined)
    unnamed()
  })

  /** The administrator, or another, signed in, at a window size, in a theme. */
  const signedIn = async (
    name: string,
    node: RunningNode,
    size: string,
    username = ADMIN,
  ): Promise<Browser> => {
    const b = await openBrowser({ daemon, wrapper }, name, node, size)
    open.push(b.close)
    await masterSignIn(b, username, PASSWORD)
    await holds(b, "location.pathname !== '/sign-in'", 'signed in')
    await b.script("localStorage.setItem('mason-appearance', 'light')")
    return b
  }
  const drawn = async (b: Browser): Promise<void> => {
    await holds(b, `${object('master')} != null`, 'the map')
    await holds(
      b,
      "document.querySelector('.m-topology__loading') == null",
      'the skeleton gone',
    )
    await pause()
  }
  const record = async (
    b: Browser,
    file: string,
    during: () => Promise<void>,
  ): Promise<void> => {
    const name = file.replace(/\.mp4$/, '')
    await b.command('startRecording', name)
    try {
      await during()
    } finally {
      await b.command('stopRecording')
    }
    keepRecording(name, file)
  }

  /** A cluster with every kind of object, all of it fake or on this computer. */
  const wholeCluster = async (
    name: string,
    /** How many readings each machine has, one every 2 minutes up to now. */
    readings = 1,
  ): Promise<{
    c: Cluster
    master: Master
    cloud: TestCloud
    /** The devices the engine lists, which \`list\` puts in place and says so. */
    devices: Json[]
    list: (event?: string) => void
    vm: (purpose: string) => Promise<string>
    boot: (pool: string) => Promise<void>
    mesh: (node: string) => string
  }> => {
    const dir = path.join(root, name)
    const cloud = new TestCloud(dir)
    const c = await cluster(path.join(dir, 'cluster'), {
      admin: ADMIN,
      engine: { binary: fakeEngineBinary(path.join(root, `${name}-bin`)) },
      // What this computer is doing is not the test's: see the readings below.
      master: { monitor: { platform: 'win32' } },
      workers: ['example-mac', 'example-linux'].map((worker) => ({
        name: worker,
        monitor: { platform: 'win32' as const },
      })),
      masterOptions: {
        cloud: {
          provider: () => cloud,
          publicAddress: async () => '203.0.113.7',
          github: () => ({ repository: 'EdgeApp/mason', version }),
          releaseAssets: async () => [
            `mason-${version}-linux-x64.tar.gz`,
            'install.sh',
          ],
          tickMs: 200,
          pairTimeoutMs: 20_000,
        },
      },
    })
    open.push(async () => {
      await c.close()
      await cloud.close()
    })
    const master = c.master.master!
    await c.startHost('example-host')
    await master.settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'example-cloud',
          name: 'Example cloud',
          provider: 'digitalocean',
          key: 'dop_v1_' + 'a'.repeat(64),
        },
        {
          id: 'example-farm',
          name: 'Example farm',
          provider: 'aws',
          // AWS's own documented example keys.
          key: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
          accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
          deviceFarmProject: 'example-project',
        },
      ],
    })
    await master.settings.set(localOperator, 'cloud', {
      monthlyBudget: 200,
      pools: [
        poolSetting('example-build'),
        poolSetting('example-browsers', {
          labels: [],
          browsers: { generic: 2, gpu: 0, videoDecode: 0, hevc: 0 },
        }),
      ],
    })
    // Each machine's reading is there from the start: one that came later
    // would add a line under a name while a scenario measures.
    const reading = (cpuPercent: number): Json => ({
      ageMs: 0,
      cpuPercent,
      cpuPeakPercent: cpuPercent + 10,
      load: [1.9, 2.8, 2.4],
      memoryUsedBytes: 2 * 2 ** 30,
      memoryTotalBytes: 8 * 2 ** 30,
      diskUsedBytes: 40e9,
      diskTotalBytes: 100e9,
      receivedKbps: 120,
      sentKbps: 30,
    })
    for (let ago = readings - 1; ago >= 0; ago--) {
      const then = (cpuPercent: number): Json => ({
        ...reading(Math.round(cpuPercent + 6 * Math.sin(ago / 3))),
        ageMs: ago * 120_000,
        memoryUsedBytes: (2 + Math.sin(ago / 5)) * 2 ** 30,
        receivedKbps: 42_000 - 30_000 * Math.cos(ago / 4),
        sentKbps: 17_000,
      })
      const say = readings === 1 ? reading : then
      master.nodeMonitors.setOwn(say(18))
      for (const [worker, cpu] of [
        ['example-mac', 42],
        ['example-linux', 7],
      ] as const)
        void master.nodeMonitors.methods().events![NODE_MONITOR]!(
          say(cpu),
          master.registry.link(c.fingerprint(worker))!,
        )
    }
    // Device Farm is on for the page to read, and asks AWS nothing.
    const setting = master.deviceFarmSetting.bind(master)
    master.deviceFarmSetting = (): ReturnType<typeof setting> => ({
      ...setting(),
      account: 'example-farm',
    })
    const devices: Json[] = []
    const home = path.join(c.root, 'master-daemon')
    const list = (event?: string): void => {
      setFakeFrontListing(home, devices)
      if (event != null)
        sendFakeFrontEvent(home, { type: event, device: 'any' })
    }
    list()
    return {
      c,
      master,
      cloud,
      devices,
      list,
      vm: async (purpose): Promise<string> => {
        const { id } = await master.testMachines.create(localOperator, {
          platform: { os: 'ubuntu', version: '24.04' },
          ttlMinutes: 60,
          purpose,
        })
        return id
      },
      boot: async (pool): Promise<void> =>
        await (
          master.pools as unknown as {
            create(pool: Json, installer: Json): Promise<void>
          }
        ).create(master.pools.pool(pool), {
          repository: 'EdgeApp/mason',
          version,
        }),
      mesh: (node): string => {
        const { meshName } = master.registry.get(c.fingerprint(node))!
        assert(meshName != null, `${node} has a mesh name`)
        return meshName
      },
    }
  }
  const phone = (id: string, node: string, more: Json = {}): Json => ({
    id: `${id}@${node}`,
    localId: id,
    platform: 'ios',
    kind: 'device',
    name: `Example ${id}`,
    model: 'Example 15',
    state: 'online',
    ...more,
  })
  const web = (id: string, node: string, more: Json = {}): Json =>
    phone(id, node, {
      platform: 'web',
      kind: undefined,
      name: id,
      model: undefined,
      ...more,
    })
  const lease = (): Json => ({
    holder: 'account:1',
    label: 'example tests',
    expiresAt: new Date(Date.now() + HOUR).toISOString(),
  })

  it('T1 the whole cluster is in view with nothing over anything else, both ways and in both themes; it pans, zooms about the pointer, fits, turns and folds', async () => {
    const { c, master, devices, list, vm, boot, mesh } =
      await wholeCluster('t1')
    trust(wrapper, [c.master])
    const [mac, linux] = [mesh('example-mac'), mesh('example-linux')]
    devices.push(
      phone('phone', mac),
      phone('tablet', mac, { platform: 'ipados', lease: lease() }),
      phone('robot', linux, { platform: 'android' }),
      phone('emulator', linux, { platform: 'android', kind: 'emulator' }),
      phone('df-example', mac, { name: 'Example rented phone' }),
      web('browser-1', mac, { lease: lease() }),
      web('browser-2', mac),
    )
    list()
    await vm('example tests')
    await vm('more example tests')
    await boot('example-build')
    await c.until(
      () => master.pools.machines()[0]?.state === 'ready',
      30_000,
      'the pool machine paired',
    )
    const b = await signedIn('topology-t1', c.master, '1440x900')
    await b.open('/projects')
    await holds(b, "document.querySelector('h1') != null", 'Projects')
    await b.tap('.m-sidebar a[href="/topology"]')
    await drawn(b)
    assert.equal(
      await value(
        b,
        "document.querySelector('.m-sidebar [aria-current=page]').textContent.slice(1)",
      ),
      'Topology',
    )
    await b.shot('nav-after.png')
    const direction = "localStorage.getItem('mason-topology-direction')"
    const isAcross =
      'document.querySelector(\'[aria-label="Turn the map top to bottom"]\') != null'
    if ((await value(b, isAcross)) !== 'true')
      await b.tap('[aria-label="Turn the map left to right"]')
    await holds(b, isAcross, 'left to right')
    await pause()
    await b.tap('[aria-label="Fit the whole map"]')
    await pause()
    await tidy(b, 'left to right')
    await b.shot('topology-wide.png')

    // A drag, a trackpad and the arrows pan; each takes the map with it.
    const start = await middle(b, 'master')
    const near = (a: number, z: number, what: string, by = 1): void =>
      assert(Math.abs(a - z) <= by, `${what}: ${a} is not ${z}`)
    await b.script(`
      const send = (on, type, x, y) => on.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y }))
      send(${MAP}, 'pointerdown', 700, 700); send(window, 'pointermove', 760, 660); send(window, 'pointerup', 760, 660)`)
    await pause(200)
    let now = await middle(b, 'master')
    near(now.x, start.x + 60, 'dragged across')
    near(now.y, start.y - 40, 'dragged up')
    const wheel = async (fields: string, at = start): Promise<void> => {
      await b.script(
        `${MAP}.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: ${at.x}, clientY: ${at.y}, ${fields} }))`,
      )
      await pause(200)
    }
    await wheel('deltaX: 60, deltaY: -40')
    now = await middle(b, 'master')
    near(now.x, start.x, 'scrolled back')
    near(now.y, start.y, 'scrolled back')
    await b.script(`${MAP}.focus()`)
    await b.command('pressKey', { key: 'right' })
    await pause()
    near((await middle(b, 'master')).x, start.x - 80, 'the arrow')
    await b.command('pressKey', { key: 'left' })
    await pause()

    // Zoomed by a wheel, Control with one, and two fingers, what is under the pointer stays there.
    const scale = async (): Promise<number> =>
      Number(
        await value(
          b,
          "/scale\\(([\\d.]+)\\)/.exec(document.querySelector('.m-topology__world').style.transform)[1]",
        ),
      )
    const about = `node:${c.fingerprint('example-mac')}`
    for (const fields of [
      'deltaY: -100',
      'deltaY: 100',
      'deltaY: -20, ctrlKey: true',
      'deltaY: 20, ctrlKey: true',
    ]) {
      const at = await middle(b, about)
      const was = await scale()
      await wheel(fields, at)
      const then = await middle(b, about)
      near(then.x, at.x, `under the pointer after ${fields}`)
      near(then.y, at.y, `under the pointer after ${fields}`)
      assert.equal(
        (await scale()) > was,
        fields.includes('-'),
        `the zoom after ${fields}`,
      )
    }
    const spot = await middle(b, about)
    const unpinched = await scale()
    await b.script(`
      const send = (on, type, id, x) => on.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: id, pointerType: 'touch', button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: ${spot.y} }))
      send(${MAP}, 'pointerdown', 1, ${spot.x - 50}); send(${MAP}, 'pointerdown', 2, ${spot.x + 50})
      for (let n = 1; n <= 10; n++) { send(window, 'pointermove', 1, ${spot.x - 50} - n * 3); send(window, 'pointermove', 2, ${spot.x + 50} + n * 3) }
      send(window, 'pointerup', 1, 0); send(window, 'pointerup', 2, 0)`)
    await pause(200)
    near((await middle(b, about)).x, spot.x, 'between two fingers')
    near(await scale(), Math.min(2.5, unpinched * 1.6), 'pinched', 0.02)
    await b.tap('[aria-label="Zoom out"]')
    await pause()
    assert((await scale()) < unpinched * 1.6)
    await b.tap('[aria-label="Fit the whole map"]')
    await pause()
    await tidy(b, 'fitted again')

    // Turned, each object passes through places between its old and its new one, and the choice is kept.
    const turned = await slowed(
      b,
      async () => await b.tap('[aria-label="Turn the map top to bottom"]'),
    )
    for (const id of [about, 'pool:example-build', 'account:example-cloud']) {
      travels(turned, id, 0)
      travels(turned, id, 1)
    }
    assert.equal(await value(b, direction), 'down')
    await b.script("localStorage.setItem('mason-appearance', 'dark')")
    await b.open('/topology')
    await drawn(b)
    assert.equal(await value(b, direction), 'down')
    assert.equal(await value(b, isAcross), 'false')
    await tidy(b, 'top to bottom')
    await b.shot('topology-dark-down.png')

    // Folded and opened, the pressed object stays where it is on every frame.
    const STILL = `const r = ${object('account:example-cloud')}.querySelector('.m-topology__plate').getBoundingClientRect(); return { x: r.x, y: r.y }`
    const fold = '[data-fold="account:example-cloud"]'
    for (const [label, count] of [
      ['Show', 0],
      ['Hide', 1],
    ] as const) {
      const frames = await slowed(b, async () => await b.tap(fold), STILL)
      const off = frames.map(({ x, y }) =>
        Math.hypot(x - frames[0].x, y - frames[0].y),
      )
      assert(
        off.every((by) => by <= 1),
        `the pressed object stays put: off by ${off.map((by) => by.toFixed(1)).join(' ')}`,
      )
      await holds(
        b,
        `document.querySelector('${fold}').ariaLabel.startsWith('${label}') && document.querySelectorAll('[data-object="pool:example-build"]').length === ${count}`,
        `${label} it`,
      )
    }

    // Focus on something out of view brings it in.
    for (let n = 0; n < 6; n++) await b.tap('[aria-label="Zoom in"]')
    await pause()
    await b.script(`${MAP}.focus()`)
    for (let n = 0; n < 3; n++) {
      await b.command('pressKey', { key: 'Tab' })
      await pause()
      assert.equal(
        await value(
          b,
          `(() => { const r = document.activeElement.getBoundingClientRect(); const m = ${MAP}.getBoundingClientRect(); return r.left >= m.left - 1 && r.top >= m.top - 1 && r.right <= m.right + 1 && r.bottom <= m.bottom + 1 })()`,
        ),
        'true',
        'the focused object is in view',
      )
    }

    // The map in motion, at its own speed.
    await b.script("localStorage.setItem('mason-appearance', 'light')")
    await b.open('/projects')
    await holds(b, "document.querySelector('h1') != null", 'Projects')
    await record(b, 'topology-move.mp4', async () => {
      await pause(600)
      await b.tap('.m-sidebar a[href="/topology"]')
      await drawn(b)
      await b.script(`
        const send = (on, type, x, y) => on.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y }))
        send(${MAP}, 'pointerdown', 700, 700)
        let n = 0
        const go = () => { n += 1; send(window, 'pointermove', 700 + 120 * Math.sin(n / 12), 700 + 40 * Math.sin(n / 6)); if (n < 76) requestAnimationFrame(go); else send(window, 'pointerup', 700, 700) }
        go()`)
      await pause(2000)
      await b.tap('[aria-label="Fit the whole map"]')
      await pause(800)
      for (let n = 0; n < 5; n++) {
        await b.tap('[aria-label="Zoom out"]')
        await pause(450)
      }
      await pause(600)
      for (let n = 0; n < 5; n++) {
        await b.tap('[aria-label="Zoom in"]')
        await pause(450)
      }
      await b.tap(fold)
      await pause(1200)
      await b.tap(fold)
      await pause(1200)
      await b.tap('[aria-label="Turn the map left to right"]')
      await pause(1500)
    })

    // A phone, and text twice the size.
    const narrow = await signedIn('topology-t1-narrow', c.master, '390x844')
    await narrow.open('/topology')
    await narrow.script(
      "document.documentElement.style.scrollbarWidth = 'none'",
    )
    await drawn(narrow)
    await tidy(narrow, 'on a phone')
    assert.equal(
      await value(
        narrow,
        "getComputedStyle(document.querySelector('.m-topbar__title')).visibility + document.querySelector('.m-topbar__title').textContent",
      ),
      'visibleTopology',
    )
    await narrow.shot('topology-narrow.png')
    for (const page of [b, narrow]) {
      await page.script("document.documentElement.style.fontSize = '200%'")
      await pause()
      assert.equal(
        await value(
          page,
          `document.documentElement.scrollWidth <= innerWidth && ${MAP}.getBoundingClientRect().height > 200`,
        ),
        'true',
        'text at 200%',
      )
    }
  })

  it('T2 what changes in the cluster changes on the map with no reload: a lease, a VM, a pool machine, a phone prepared, browsers and a rented phone', async () => {
    const { c, master, cloud, devices, list, vm, boot, mesh } =
      await wholeCluster('t2')
    trust(wrapper, [c.master])
    const mac = mesh('example-mac')
    const mine = phone('phone', mac)
    const preparing = phone('second', mac, { prep: { state: 'preparing' } })
    const own = web('browser-1', mac)
    devices.push(mine, preparing, own)
    list()
    const b = await signedIn('topology-t2', c.master, '1440x900')
    await b.open('/topology')
    await drawn(b)
    await b.script('window.masonSamePage = true')
    const id = (device: Json): string => `device:${device.id}`
    const label = (of: string): string => `${object(of)}?.ariaLabel ?? ''`
    const says = async (of: string, word: string): Promise<void> =>
      await holds(b, `(${label(of)}).includes(', ${word}')`, `${of}: ${word}`)

    // A phone finishes preparing, which the engine sends no event for.
    await says(id(preparing), 'Preparing')
    delete preparing.prep
    list()
    await says(id(preparing), 'Free')

    await record(b, 'topology-live.mp4', async () => {
      await pause(500)
      await says(id(mine), 'Free')
      mine.lease = lease()
      list('lease.granted')
      await says(id(mine), 'Taken')
      await pause(800)

      // A VM grows from its pool, its neighbours making room, and goes again.
      let made = ''
      const grown = await slowed(
        b,
        async () => {
          made = `vm:${await vm('example tests')}`
          await holds(b, `${object(made)} != null`, 'the VM')
        },
        PLACES,
        1200,
      )
      travels(grown, made, 2)
      travels(grown, `tray:pool:example-build:vm:temporary`, 2)
      await holds(b, `Number(${object(made)}.style.opacity) === 1`, 'grown')
      await says(made, 'Ready')
      const left = await slowed(
        b,
        async () => {
          master.testMachines.destroy(localOperator, made.slice(3))
          await holds(
            b,
            `!(Number(${object(made)}?.style.opacity ?? 0) === 1)`,
            'it leaves',
          )
        },
        PLACES,
        1200,
      )
      travels(left, made, 2)
      await holds(b, `${object(made)} == null`, 'the VM gone')
      await pause(500)

      // A pool's machine pairs and changes where it stands.
      cloud.bootDelayMs = 4_000
      const making = boot('example-build')
      await holds(
        b,
        `document.querySelector('[data-kind=machine]') != null`,
        'the machine being made',
      )
      const machine = await value(
        b,
        "document.querySelector('[data-kind=machine]').dataset.object",
      )
      await b.script(`window.masonMachine = ${object(machine)}`)
      await making
      await says(machine, 'Ready')
      assert.equal(
        await value(b, `${object(machine)} === window.masonMachine`),
        'true',
        'the same object, in place',
      )
      await pause(500)

      // A rented phone comes under its account, and goes.
      const rented = phone('df-example', mac, { name: 'Example rented phone' })
      const came = await slowed(b, async () => {
        devices.push(rented)
        list('device.added')
        await holds(b, `${object(id(rented))} != null`, 'the rented phone')
      })
      travels(came, id(rented), 2)
      assert.equal(
        await value(
          b,
          `document.querySelector('[data-tray="tray:account:example-farm:device:temporary"]') != null`,
        ),
        'true',
        'in its account’s dashed tray',
      )
      await pause(800)
      devices.splice(devices.indexOf(rented), 1)
      list('device.removed')
      await holds(b, `${object(id(rented))} == null`, 'the rented phone gone')
      await pause(500)
    })

    // A browser leased on a node joins that node's Browsers; one on a pool's machine, its pool.
    const browsers = `browsers:${c.fingerprint('example-mac')}`
    own.lease = lease()
    list('lease.granted')
    await holds(
      b,
      `${object(id(own))} != null && ${object(browsers)}.textContent.includes('1 of 1 in use')`,
      'the browser on its node',
    )
    await boot('example-browsers')
    const pooled = await c.until(
      () =>
        master.pools
          .machines()
          .find(
            (machine: Json) =>
              machine.pool === 'example-browsers' && machine.fingerprint,
          ) as Json,
      30_000,
      'the browser machine paired',
    )
    const other = web(
      'browser-2',
      master.registry.get(pooled.fingerprint)!.meshName!,
      { lease: lease() },
    )
    devices.push(other)
    list('lease.granted')
    await holds(
      b,
      `document.querySelector('[data-tray="tray:pool:example-browsers:browser:temporary"]') != null && ${object(id(other))} != null`,
      'the browser in its pool',
    )
    await says(id(other), 'Taken')
    assert.equal(await value(b, 'window.masonSamePage'), 'true', 'no reload')
  })

  /** What the open details say. */
  const PANE = "document.querySelector('.m-sidepane--right[data-open]')"
  /** The title of the open details, once the one before has faded. */
  const titled = async (b: Browser, name: string): Promise<void> =>
    await holds(
      b,
      `${PANE}?.querySelector('h2').textContent === ${JSON.stringify(name)}`,
      `the details of ${name}`,
    )
  /** Where the pane stands and how much of it shows; the page's own slides are ten times as long while it is read. */
  const PANE_AT =
    "const r = document.querySelector('.m-sidepane--right')?.getBoundingClientRect(); return { x: r?.x, y: r?.y }"
  const slides = async (
    b: Browser,
    act: () => Promise<void>,
    ms: number,
    read = PANE_AT,
    /** The durations that are drawn out. */
    names = ['sheet-in', 'sheet-out'],
  ): Promise<Json[]> => {
    const list = JSON.stringify(names)
    const last = async (seconds: string): Promise<void> =>
      void (await b.script(
        `for (const name of ${list}) document.documentElement.style.setProperty('--m-dur-' + name, '${seconds}')`,
      ))
    await last('2s')
    await startFrames(b, read, ms)
    await act()
    const frames = await collectFrames(b)
    await b.script(
      `for (const name of ${list}) document.documentElement.style.removeProperty('--m-dur-' + name)`,
    )
    return frames
  }
  /** It went from one place to the other, through places between, and never past either. */
  const slid = (
    frames: Json[],
    axis: 'x' | 'y',
    [from, to]: [number, number],
    what: string,
  ): void => {
    const at = frames
      .map((frame) => frame[axis] as number | undefined)
      .filter((one): one is number => one != null)
    const way = at.map((one) => (one - from) / (to - from))
    assert(
      way.every((part) => part > -0.01 && part < 1.01),
      `${what} never goes past: ${at.join(' ')}`,
    )
    assert(
      way.some((part) => part > 0.05 && part < 0.95),
      `${what} is seen on its way: ${at.join(' ')}`,
    )
    for (const [n, part] of way.entries())
      assert(n === 0 || part >= way[n - 1]! - 0.001, `${what} goes on`)
  }

  /** Presses a filter's or a switch's label, by what it starts with. */
  const tick = async (b: Browser, words: string): Promise<void> =>
    void (await b.script(
      `const label = [...document.querySelectorAll('.m-filters label')].find((e) => e.textContent.startsWith(${JSON.stringify(words)})); if (label == null) throw new Error('No ' + ${JSON.stringify(words)}); label.scrollIntoView({ block: 'nearest' }); label.querySelector('input').click()`,
    ))
  /** What the note over the map says; nothing while there is none. */
  const noted = async (b: Browser, text: string | undefined): Promise<void> =>
    await holds(
      b,
      `(document.querySelector('.m-topology__noted:not([inert]) .m-chip')?.textContent ?? 'none') === '${text ?? 'none'}'`,
      `the note: ${text}`,
    )
  const NOTE_AT =
    "const r = document.querySelector('.m-topology__note')?.getBoundingClientRect(); return { x: r?.x, y: r?.y }"
  /** The ids of the objects on the map, in order of name. */
  const ids = async (b: Browser): Promise<string[]> =>
    JSON.parse(
      await value(
        b,
        "JSON.stringify([...document.querySelectorAll('[data-object]:not([inert])')].map((e) => e.dataset.object).sort())",
      ),
    ) as string[]

  it('T3 only a master: its empty state, and a node paired from it; an engine that stops and a read that fails say so over the map, which stays', async () => {
    const c = await cluster(path.join(root, 't3', 'cluster'), {
      admin: ADMIN,
      engine: { binary: fakeEngineBinary(path.join(root, 't3-bin')) },
    })
    open.push(async () => await c.close())
    trust(wrapper, [c.master])
    const master = c.master.master!
    setFakeFrontListing(path.join(c.root, 'master-daemon'), [])
    const b = await signedIn('topology-t3', c.master, '1440x900')
    await b.open('/topology')
    await drawn(b)
    await b.visible('Only the master so far')
    assert.equal(
      await value(
        b,
        `${object('master')}.getBoundingClientRect().bottom < document.querySelector('.m-topology__empty .m-empty').getBoundingClientRect().top`,
      ),
      'true',
      'the empty state is below the master',
    )
    await b.shot('topology-empty.png')

    // A worker waits to be paired, and is, from the map.
    named('example-node')
    const worker = await startNode(
      {
        role: 'worker',
        data: path.join(root, 't3', 'example-node'),
        port: 0,
        linkPort: 0,
        listen: '127.0.0.1',
        heartbeatMs: 0,
        workerOptions: { systemRun: quietMac(), vmHost: null },
      },
      () => undefined,
    )
    open.push(async () => await worker.close())
    await b.script(
      "document.querySelector('.m-topology__empty button').focus()",
    )
    await press(b, 'Pair a node')
    await b.visible('It prints the pairing key.')
    const field = async (words: string): Promise<string> =>
      `#${await value(b, `[...document.querySelectorAll('dialog[open] label')].find((e) => e.textContent.startsWith(${JSON.stringify(words)})).htmlFor`)}`
    await fill(
      b,
      (await field('Address and port')).replace(/:/g, '\\:'),
      `127.0.0.1:${worker.link!.port}`,
    )
    await fill(
      b,
      (await field('Pairing key')).replace(/:/g, '\\:'),
      worker.pairing!.key()!,
    )
    const grown = await slowed(
      b,
      async () => {
        await press(b, 'Pair node', 'dialog[open]')
        await holds(
          b,
          "document.querySelector('[data-kind=node]') != null",
          'the node',
        )
      },
      PLACES,
      2500,
    ).catch(async (error: unknown) => {
      await b.shot('topology-pair-failed.png')
      throw error
    })
    const node = `node:${master.registry.list()[0]!.fingerprint}`
    travels(grown, node, 2)
    await b.gone('Only the master so far')
    await holds(
      b,
      "document.activeElement?.matches('.m-topology__canvas')",
      'the focus on the map, as the button that had it is gone',
    )

    // The engine stops, then the read fails too: a banner each, over a map that stays.
    const TITLES =
      "[...document.querySelectorAll('.m-banners--overlay .m-grow[data-open] .m-banner__title')].map((e) => e.textContent).join('|')"
    const ENGINE = 'Test devices could not be read.'
    const READ = 'The topology could not be read again.'
    const box = `JSON.stringify(${object('master')}.getBoundingClientRect())`
    // The note of a filter stands under the banners, and travels by one's height.
    await tick(b, 'Free or idle')
    await noted(b, '1 of 1')
    await pause()
    const before = await value(b, box)
    let still = ''
    const engine = c.master.engine!
    const monitors = master.nodeMonitors
    const readings = monitors.own.bind(monitors)
    await record(b, 'topology-banner.mp4', async () => {
      await pause(500)
      await startFrames(b, NOTE_AT, 6_000)
      await engine.stop()
      sendFakeFrontEvent(path.join(c.root, 'master-daemon'), {
        type: 'device.updated',
        device: 'any',
      })
      await holds(b, `(${TITLES}).includes('${ENGINE}')`, 'the engine’s banner')
      await pause(900)
      const along = await collectFrames(b)
      slid(
        along,
        'y',
        [along[0].y, along.at(-1).y],
        'the note, as the banner comes',
      )
      assert(along.at(-1).y > along[0].y + 20, 'it stands under the banner')
      // Nobody has moved the map yet, so it has made room for the banner.
      assert.notEqual(await value(b, box), before)
      await tidy(b, 'under the banner')
      // Once the viewer has, the next banner moves nothing.
      await b.tap('[aria-label="Zoom out"]')
      await pause(900)
      still = await value(b, box)
      monitors.own = (): never => {
        throw new Error('Example failure')
      }
      await holds(b, `(${TITLES}).includes('${READ}')`, 'the read’s banner')
      await pause(900)
      assert.equal(await value(b, box), still, 'the map stays where it is')
      assert.equal(await value(b, `${object(node)} != null`), 'true')
      monitors.own = readings
      // Pressed as a person does: the banners lie over the map, and take the press.
      await b.script(
        `[...document.querySelectorAll('.m-banner')].find((e) => e.textContent.includes('${READ}')).querySelector('button').id = 'example-retry'`,
      )
      await b.tap('#example-retry')
      await holds(b, `!(${TITLES}).includes('${READ}')`, 'read again')
      await pause(900)
      // Stopped for good by `stop`, until it is let start.
      ;(engine as unknown as { stopping: boolean }).stopping = false
      engine.start()
      await holds(b, `!(${TITLES}).includes('${ENGINE}')`, 'the engine back')
      await pause(900)
    })
    assert.equal(await value(b, box), still)

    // On a phone three of them leave the lower part, which the map is fitted to.
    const narrow = await signedIn('topology-t3-narrow', c.master, '390x844')
    await narrow.open('/topology')
    await drawn(narrow)
    await engine.stop()
    sendFakeFrontEvent(path.join(c.root, 'master-daemon'), {
      type: 'device.updated',
      device: 'any',
    })
    await holds(narrow, `(${TITLES}).includes('${ENGINE}')`, 'the engine’s')
    monitors.own = (): never => {
      throw new Error('Example failure')
    }
    await holds(
      narrow,
      "document.querySelector('.m-banners__more')?.textContent === '+1 more notice'",
      'the third is behind a button',
    )
    await pause(900)
    await tidy(narrow, 'under two banners')
    // The button's words change as its width eases, with its banner's height.
    const MORE =
      "return { x: document.querySelector('.m-banners__more').getBoundingClientRect().width }"
    for (const expanded of [true, false]) {
      const frames = await slides(
        narrow,
        async () => await narrow.tap('.m-banners__more'),
        3_000,
        MORE,
        ['base', 'fast'],
      )
      slid(frames, 'x', [frames[0].x, frames.at(-1).x], 'the button')
      await pause(900)
      assert.equal(
        await value(narrow, `(${TITLES}).split('|').length`),
        expanded ? '3' : '2',
      )
      await tidy(narrow, expanded ? 'under all three' : 'under two again')
      if (expanded) await narrow.shot('topology-banners-narrow.png')
    }

    // On its side, lower still, and upright but short, the same three leave
    // every button in reach.
    for (const size of ['844x390', '844x320', '375x553']) {
      const low = await signedIn(`topology-t3-${size}`, c.master, size)
      monitors.own = readings
      await low.open('/topology')
      await drawn(low)
      monitors.own = (): never => {
        throw new Error('Example failure')
      }
      await holds(low, `(${TITLES}).includes('${READ}')`, 'its banners')
      for (const expanded of [false, true]) {
        if (expanded) await low.tap('.m-banners__more')
        await pause(900)
        assert.equal(
          await value(
            low,
            `JSON.stringify([...document.querySelectorAll('.m-banners__more, .m-topology__open, .m-topology__tools > button')].map((e) => { const r = e.getBoundingClientRect(); return r.bottom <= ${MAP}.getBoundingClientRect().bottom && e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }))`,
          ),
          '[true,true,true,true,true,true]',
          `${size} ${expanded ? 'expanded' : 'collapsed'}`,
        )
      }
      // What does not fit scrolls, and none of it shows beside the button.
      assert.equal(
        await value(
          low,
          `JSON.stringify((() => { const list = document.querySelector('.m-banners__list'), at = document.querySelector('.m-banners__more').getBoundingClientRect(), over = []; for (let to = 0; to <= list.scrollHeight - list.clientHeight; to += 4) { list.scrollTop = to; for (const x of [at.left + 8, at.right + 8]) for (let y = at.top + 1; y < at.bottom; y += 3) if (document.elementsFromPoint(x, y).some((e) => e.closest('.m-banner') != null)) over.push([to, x, y]) } return over })())`,
        ),
        '[]',
        `${size} beside the button`,
      )
      const LAST =
        "document.querySelector('.m-banners__list > .m-grow:last-child .m-banner')"
      await low.script(
        "document.querySelector('.m-banners__list').scrollTop = 999",
      )
      assert.equal(
        await value(
          low,
          `${LAST}.getBoundingClientRect().bottom <= document.querySelector('.m-banners__more').getBoundingClientRect().top`,
        ),
        'true',
        `${size} the last banner`,
      )
      await low.shot(`topology-banners-${size}.png`)
      await low.tap('.m-banners__more')
      await holds(low, `(${TITLES}).split('|').length === 2`, 'collapsed')
    }
  })

  it('T4 an object’s details: every kind and its link, its hour of load, one that goes, another person’s VM, and a sheet on a phone', async () => {
    const { c, master, devices, list, vm, boot, mesh } = await wholeCluster(
      't4',
      30,
    )
    trust(wrapper, [c.master])
    const mac = mesh('example-mac')
    devices.push(
      phone('phone', mac, {
        lease: lease(),
        osVersion: '26.2',
        reservations: [
          {
            holder: 'account:1',
            startsAt: new Date(Date.now() + 2 * HOUR).toISOString(),
            expiresAt: new Date(Date.now() + 3 * HOUR).toISOString(),
          },
        ],
      }),
      phone('robot', mac, { platform: 'android' }),
      web('browser-1', mac, { lease: lease() }),
      web('browser-2', mac),
    )
    list()
    const PURPOSE = 'example secret purpose'
    const made = await vm(PURPOSE)
    await boot('example-build')
    await c.until(
      () => master.pools.machines()[0]?.state === 'ready',
      30_000,
      'the pool machine paired',
    )
    const node = `node:${c.fingerprint('example-mac')}`
    const b = await signedIn('topology-t4', c.master, '1440x900')
    const choose = async (page: Browser, id: string): Promise<void> => {
      await page.script(`${object(id)}.click()`)
      await holds(
        page,
        `${PANE} != null && ${object(id)}.ariaPressed === 'true'`,
        `${id} selected`,
      )
    }
    await b.open('/topology')
    await drawn(b)

    // It slides in from the right edge, beside an object that stays in view.
    const width = Number(await value(b, 'innerWidth'))
    const stands = width - 23 * 16
    const came = await slides(b, async () => await choose(b, node), 3_000)
    slid(came, 'x', [width, stands], 'the pane, coming')
    await titled(b, 'example-mac')
    assert.equal(
      await value(b, `document.activeElement === ${PANE}.querySelector('h2')`),
      'true',
      'focus is on its title',
    )
    await holds(
      b,
      `${PANE}.querySelector('.m-load__plot path') != null`,
      'hour',
    )
    assert.equal(
      await value(
        b,
        `[...document.querySelectorAll('[data-lit]')].map((e) => e.dataset.line).join()`,
      ),
      `line:${node}`,
    )
    assert((await middle(b, node)).x < stands, 'in view beside them')
    await pause()
    await b.shot('topology-details.png')

    // The master has no worker of its own, and a load.
    await choose(b, 'master')
    await titled(b, 'example-master')
    await holds(
      b,
      `${PANE}.querySelector('.m-load__plot path') != null && ${PANE}.querySelector('.m-details__figures').textContent.includes('%')`,
      'the master’s hour',
    )
    // Back to its edge, the focus to the object.
    const went = await slides(
      b,
      async () => {
        await b.tap('.m-sidepane--right [aria-label="Close"]')
        await holds(b, `${PANE} == null`, 'closed')
      },
      3_000,
    )
    slid(went, 'x', [stands, width], 'the pane, going')
    await holds(
      b,
      "document.querySelector('.m-sidepane--right') == null",
      'gone',
    )
    assert.equal(
      await value(b, `document.activeElement === ${object('master')}`),
      'true',
    )

    // Every kind, and where its link goes.
    const kinds = JSON.parse(
      await value(
        b,
        "JSON.stringify([...document.querySelectorAll('[data-object]')].map((e) => [e.dataset.kind, e.dataset.object]))",
      ),
    ) as Array<[string, string]>
    const links: Record<string, [string, string]> = {
      master: ['Open Settings', '/settings'],
      node: ['Open in Nodes', '/nodes#node-'],
      host: ['Open in Nodes', '/nodes#node-'],
      account: ['Open in Cloud', '/cloud'],
      vmPool: ['Open in Cloud', '/cloud'],
      browserPool: ['Open in Cloud', '/cloud'],
      browsers: ['Open in Test devices', '/test-devices'],
      machine: ['Open in Nodes', '/nodes#node-'],
      vm: ['Open in VMs', '/test-devices?tab=vms'],
      device: ['Open in Test devices', '/test-devices'],
      browser: ['Open in Test devices', '/test-devices'],
    }
    assert.deepEqual(
      [...new Set(kinds.map(([kind]) => kind))].sort(),
      Object.keys(links).sort(),
      'every kind is on the map',
    )
    for (const [kind, [words, to]] of Object.entries(links)) {
      await choose(b, kinds.find(([one]) => one === kind)![1])
      assert.equal(
        await value(b, `${PANE}.querySelector('a.m-btn')?.textContent`),
        words,
        kind,
      )
      await b.script(`${PANE}.querySelector('a.m-btn').click()`)
      await holds(
        b,
        `(location.pathname + location.search + location.hash).startsWith('${to}') && document.querySelector('h1') != null`,
        `${kind} leads to ${to}`,
      )
      if (to.includes('#'))
        await holds(
          b,
          'document.getElementById(location.hash.slice(1)) != null',
          `${kind}’s card is there`,
        )
      await b.open('/topology')
      await drawn(b)
    }

    // At its own speed: in, one object's giving way to another's, and out.
    await record(b, 'topology-details-motion.mp4', async () => {
      await pause(600)
      await choose(b, node)
      await pause(1_800)
      await choose(b, `device:phone@${mac}`)
      await pause(1_500)
      await choose(b, 'account:example-cloud')
      await pause(1_500)
      await b.tap('.m-sidepane--right [aria-label="Close"]')
      await pause(1_200)
    })

    // The phone's has who holds it, and until when.
    await choose(b, `device:phone@${mac}`)
    for (const words of ['Current lease', 'example tests', 'Upcoming'])
      await holds(b, `${PANE}.textContent.includes('${words}')`, words)
    await b.command('pressKey', { key: 'Escape' })
    await holds(b, `${PANE} == null`, 'Escape closes them')

    // A phone: a sheet, with the object in view over it, that a drag closes.
    const narrow = await signedIn('topology-t4-narrow', c.master, '390x844')
    await narrow.open('/topology')
    await drawn(narrow)
    await choose(narrow, `device:phone@${mac}`)
    await pause()
    const top = Number(
      await value(narrow, `${PANE}.getBoundingClientRect().top`),
    )
    const shown = await middle(narrow, `device:phone@${mac}`)
    const banners = Number(
      await value(
        narrow,
        "document.querySelector('.m-banners')?.getBoundingClientRect().bottom ?? 0",
      ),
    )
    assert(top > 200, `the sheet leaves ${top} px of the window`)
    assert(
      shown.y > banners && shown.y < top,
      `${shown.y} is between ${banners} and ${top}`,
    )
    assert.equal(
      await value(narrow, "document.querySelector('dialog[open], .m-scrim')"),
      'null',
      'the map stays usable',
    )
    assert.equal(
      await value(
        narrow,
        `(() => { const tools = document.querySelector('.m-topology__tools'); const r = tools.getBoundingClientRect(); return getComputedStyle(tools).visibility === 'hidden' || (r.bottom <= ${top} && r.top >= ${banners}) })()`,
      ),
      'true',
      'the map’s buttons stand between, or are gone',
    )
    await narrow.shot('topology-details-narrow.png')
    const drag = async (by: number): Promise<void> =>
      void (await narrow.command('dragAndDrop', {
        from: { point: `195, ${Math.round(top + 20)}` },
        to: { point: `195, ${Math.round(top + 20 + by)}` },
        holdDuration: 50,
        duration: 500,
      }))
    await record(narrow, 'topology-details-phone.mp4', async () => {
      await pause(600)
      await drag(50)
      await pause(900)
      assert.equal(
        Number(await value(narrow, `${PANE}.getBoundingClientRect().top`)),
        top,
        'let go short, it is back',
      )
      await drag(260)
      await holds(narrow, `${PANE} == null`, 'dragged away')
      await pause(900)
    })
    await holds(
      narrow,
      "document.querySelector('.m-sidepane--right') == null",
      'the sheet gone',
    )
    // Text twice the size: nothing scrolls sideways.
    await narrow.script("document.documentElement.style.fontSize = '200%'")
    await choose(narrow, `device:phone@${mac}`)
    await pause()
    assert.equal(
      await value(
        narrow,
        `document.documentElement.scrollWidth <= innerWidth && ${PANE}.querySelector('.m-sidepane__body').scrollWidth <= ${PANE}.querySelector('.m-sidepane__body').clientWidth && ${PANE}.querySelector('h2').clientWidth > 250`,
      ),
      'true',
      'text at 200%',
    )

    // A manager reads of another person's VM all but what it is for.
    const p = clientParameters(
      Buffer.from('topology-mona'.padEnd(16, '-')).toString('hex').slice(0, 32),
      DEFAULT_PASSWORD_COSTS,
    )
    await master.people.create(localOperator, {
      name: 'Mona Manager',
      username: 'mona',
      role: 'manager',
      emails: ['mona@example.test'],
      password: {
        clientHash: await clientPasswordHash(PASSWORD, p),
        clientParameters: p,
      },
    })
    const mona = await signedIn(
      'topology-t4-mona',
      c.master,
      '1440x900',
      'mona',
    )
    await mona.open('/topology')
    await drawn(mona)
    await choose(mona, `vm:${made}`)
    await titled(mona, 'VM')
    await holds(
      mona,
      `${PANE}.textContent.includes('Ends in')`,
      'its time left',
    )
    assert.equal(
      await value(mona, `${PANE}.querySelector('a.m-btn')`),
      'null',
      'no link',
    )
    await mona.script(
      `window.masonRead = undefined; Promise.all(['/api/v2/topology', '/api/v2/topology/load?vm=${made}'].map((path) => fetch(path).then((answer) => answer.text()))).then((all) => { window.masonRead = document.documentElement.outerHTML + all.join() })`,
    )
    await holds(mona, 'window.masonRead != null', 'both read')
    assert.equal(
      await value(
        mona,
        `window.masonRead.includes('${made}') && !window.masonRead.includes('${PURPOSE}')`,
      ),
      'true',
      'its purpose is nowhere',
    )

    // It goes while its details are open, which stay and say so.
    await choose(b, `vm:${made}`)
    await titled(b, PURPOSE)
    master.testMachines.destroy(localOperator, made)
    await b.visible('This is no longer in the cluster.')
    await holds(b, `${object(`vm:${made}`)} == null`, 'gone from the map')
    await titled(b, PURPOSE)

    // A node that goes offline has no figures from the moment it says so.
    await choose(b, node)
    await holds(
      b,
      `${PANE}.querySelector('.m-details__figures').textContent.includes('%')`,
      'its figures',
    )
    await c.stopWorker('example-mac')
    await holds(
      b,
      `${PANE}.querySelector('.m-sidepane__head').textContent.includes('Offline')`,
      'offline',
    )
    await pause(500)
    assert.equal(
      await value(
        b,
        `${PANE}.querySelector('.m-details__figures').textContent.includes('%')`,
      ),
      'false',
    )

    // On a phone it leaves a second banner: what is chosen stands clear of
    // both, in the strip over the sheet.
    await narrow.script("document.documentElement.style.fontSize = ''")
    await narrow.open('/topology')
    await drawn(narrow)
    for (let n = 0; n < 2; n++) await narrow.tap('[aria-label="Zoom out"]')
    await pause(900)
    for (const id of [`device:phone@${mac}`, `device:robot@${mac}`, node]) {
      await choose(narrow, id)
      await pause(1200)
      const [from, least, most, to] = JSON.parse(
        await value(
          narrow,
          `JSON.stringify((() => { const all = [...document.querySelectorAll('.m-banners .m-banner')].map((e) => e.getBoundingClientRect().bottom), r = ${object(id)}.getBoundingClientRect(); return [Math.max(...all), r.top, r.bottom, ${PANE}.getBoundingClientRect().top] })())`,
        ),
      ) as [number, number, number, number]
      assert(most - least <= to - from, `${id} fits: ${most - least}`)
      assert(
        least >= from && most <= to,
        `${id} at ${least} to ${most}, between ${from} and ${to}`,
      )
      if (id === node) await narrow.shot('topology-details-two-banners.png')
      await narrow.tap('.m-sidepane--right [aria-label="Close"]')
      await holds(narrow, `${PANE} == null`, 'closed')
    }
    // One too tall for the strip stands at its top, its lower end under the sheet.
    for (let n = 0; n < 4; n++) await narrow.tap('[aria-label="Zoom in"]')
    await pause(900)
    for (const id of [`device:phone@${mac}`, 'master']) {
      await choose(narrow, id)
      await pause(1200)
      const [from, least, most, to] = JSON.parse(
        await value(
          narrow,
          `JSON.stringify((() => { const all = [...document.querySelectorAll('.m-banners .m-banner')].map((e) => e.getBoundingClientRect().bottom), r = ${object(id)}.getBoundingClientRect(); return [Math.max(...all), r.top, r.bottom, ${PANE}.getBoundingClientRect().top] })())`,
        ),
      ) as [number, number, number, number]
      assert(most - least > to - from, `${id} is too tall: ${most - least}`)
      assert(Math.abs(least - from) < 1, `${id} at ${least}, under ${from}`)
      if (id === 'master') await narrow.shot('topology-details-tall.png')
      await narrow.tap('.m-sidepane--right [aria-label="Close"]')
      await holds(narrow, `${PANE} == null`, 'closed')
    }
  })

  it('T5 the filters: what matches with its parents and how many, none, faint, spotlight, labels, the layout and scrolling; the pane, its button and the sheet on a phone', async () => {
    const { c, devices, list, vm, mesh } = await wholeCluster('t5')
    trust(wrapper, [c.master])
    const [mac, linux] = [mesh('example-mac'), mesh('example-linux')]
    devices.push(
      phone('phone', mac),
      phone('tablet', mac, { platform: 'ipados', lease: lease() }),
      phone('robot', linux, { platform: 'android' }),
      web('browser-1', mac, { lease: lease() }),
      web('browser-2', mac),
    )
    list()
    await vm('example tests')
    const node = `node:${c.fingerprint('example-mac')}`
    const robot = `device:robot@${linux}`
    const tablet = `device:tablet@${mac}`
    const used = [
      `browsers:${c.fingerprint('example-mac')}`,
      `device:browser-1@${mac}`,
      tablet,
      'master',
      node,
    ].sort()
    const b = await signedIn('topology-t5', c.master, '1440x900')
    await b.open('/topology')
    await drawn(b)
    await holds(b, `${object(robot)} != null`, 'the devices')
    await pause()
    const FILTERS = "document.querySelector('.m-sidepane--left[data-open]')"
    const BUTTON =
      "document.querySelector('.m-topology__opens:not([inert]) .m-topology__open')"
    const all = await ids(b)
    const total = all.length - 1
    // Open from the start, it leaves the focus to the page, and the map the room beside it.
    assert.equal(
      await value(
        b,
        `${FILTERS} != null && ${BUTTON} == null && !${FILTERS}.contains(document.activeElement)`,
      ),
      'true',
    )
    await tidy(b, 'beside the filters')
    await b.shot('topology-filters.png')

    // In use: the rest travel into their parents, which stay, and the note counts.
    const left = await slowed(b, async () => await tick(b, 'In use'))
    travels(left, robot, 2)
    assert.deepEqual(await ids(b), used)
    await noted(b, `2 of ${total}`)
    await tidy(b, 'only what is in use')
    await press(b, 'Clear', '.m-topology__note')
    await noted(b, undefined)
    await pause()
    assert.deepEqual(await ids(b), all)

    // A search that finds nothing says so, under the master.
    const find = '.m-filters input[aria-label="Find an object"]'
    await fill(b, find, 'nothing like this')
    await b.visible('Nothing matches')
    await pause()
    assert.deepEqual(await ids(b), ['master'])
    await press(b, 'Clear filters', '.m-topology__empty:not([inert])')
    await b.gone('Nothing matches')
    assert.equal(await value(b, `document.querySelector('${find}').value`), '')
    await fill(b, find, 'example robot')
    await noted(b, `1 of ${total}`)
    // A VM's system is a Linux by any name.
    await fill(b, find, 'ubuntu linux')
    await noted(b, `1 of ${total}`)
    await fill(b, find, '')
    await noted(b, undefined)
    await pause()

    // A match inside a folded branch is drawn, and the fold comes back with the rest.
    const FOLD = `document.querySelector('[data-fold=${JSON.stringify(node)}]')`
    await b.script(`${FOLD}.click()`)
    await pause()
    assert(!(await ids(b)).includes(tablet), 'folded')
    await fill(b, find, 'example tablet')
    await noted(b, `1 of ${total}`)
    await pause()
    assert.deepEqual(await ids(b), [tablet, 'master', node].sort())
    assert.equal(await value(b, `${FOLD}.ariaExpanded`), 'true')
    await tidy(b, 'opened down to the match')
    const folds = await slowed(
      b,
      async () => await press(b, 'Clear', '.m-topology__note'),
    )
    travels(folds, tablet, 2)
    assert.equal(await value(b, `${FOLD}.ariaExpanded`), 'false')
    assert(!(await ids(b)).includes(tablet), 'folded again')
    await b.script(`${FOLD}.click()`)
    await pause()
    await b.tap('[aria-label="Fit the whole map"]')
    await pause()

    // Kept faint, nothing moves: the rest fades where it stands, and back.
    const FADES = `const e = ${object(robot)}; const at = /opacity\\(([\\d.]+)\\)/.exec(getComputedStyle(e).filter); return { faint: at == null ? 1 : Number(at[1]), x: e.style.transform }`
    const faded = async (
      act: () => Promise<void>,
      way: [number, number],
      what: string,
    ): Promise<void> => {
      const frames = await slides(b, act, 2_600, FADES, ['fast'])
      slid(
        frames.map(({ faint }) => ({ x: faint })),
        'x',
        way,
        what,
      )
      assert.equal(new Set(frames.map(({ x }) => x)).size, 1, 'nothing moves')
    }
    await tick(b, 'Keep the rest, faint')
    await faded(async () => await tick(b, 'In use'), [1, 0.28], 'faint')
    assert.deepEqual(await ids(b), all)
    assert.equal(
      await value(
        b,
        "[...document.querySelectorAll('[data-object]:not([data-faint])')].map((e) => e.dataset.object).sort().join()",
      ),
      used.join(),
    )
    await faded(async () => await tick(b, 'In use'), [0.28, 1], 'and back')
    await tick(b, 'Keep the rest, faint')

    // The spotlight dims all but the selection's family.
    await tick(b, 'Spotlight the selection')
    await b.script(`${object(node)}.click()`)
    await holds(
      b,
      `${object(robot)}.matches('[data-faint]') && ![${JSON.stringify(node)}, ${JSON.stringify(tablet)}, 'master'].some((id) => document.querySelector('[data-object=' + JSON.stringify(id) + ']').matches('[data-faint]'))`,
      'the spotlight',
    )
    await b.command('pressKey', { key: 'Escape' })
    await holds(b, "document.querySelector('[data-faint]') == null", 'off')
    await tick(b, 'Spotlight the selection')
    await pause()

    // A group grows open; a label's line comes as everything travels to its new place.
    const GROUP = `return { y: [...document.querySelectorAll('.m-expander')].at(-1).getBoundingClientRect().height }`
    const grown = await slides(
      b,
      async () => await press(b, 'Labels', '.m-filters'),
      2_600,
      GROUP,
      ['base'],
    )
    slid(grown, 'y', [grown[0].y, grown.at(-1).y], 'the group')
    const placed = await slowed(b, async () => await tick(b, 'State in words'))
    travels(placed, node, 1)
    await holds(b, `${object(tablet)}.textContent.includes('Taken')`, 'words')
    await tidy(b, 'with a line more')
    await tick(b, 'Address')
    await pause()
    await tidy(b, 'with every line')
    await tick(b, 'Address')
    await tick(b, 'State in words')
    await pause()

    // The layout is one setting with the button that turns the map.
    const pressed = async (label: string): Promise<string> =>
      await value(
        b,
        `document.querySelector('.m-filters [aria-label="${label}"] [aria-pressed=true]').textContent`,
      )
    for (const [words, other] of [
      ['Top to bottom', 'Turn the map left to right'],
      ['Left to right', 'Turn the map top to bottom'],
    ] as const) {
      await press(b, words, '.m-filters')
      await holds(
        b,
        `document.querySelector('[aria-label="${other}"]') != null`,
        words,
      )
      assert.equal(await pressed('Layout'), words)
    }
    await pause()
    await tidy(b, 'turned')

    // Scrolling does as it is told.
    const camera = async (): Promise<string[]> =>
      (
        await value(
          b,
          "/translate\\((.+)\\) scale\\((.+)\\)/.exec(document.querySelector('.m-topology__world').style.transform).slice(1).join('|')",
        )
      ).split('|')
    for (const [words, zooms] of [
      ['Pans', false],
      ['Zooms', true],
      ['Auto', true],
    ] as const) {
      await press(b, words, '.m-filters')
      assert.equal(await pressed('Scrolling'), words)
      const [, was] = await camera()
      const at = await middle(b, 'master')
      await b.script(
        `${MAP}.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: ${at.x}, clientY: ${at.y}, deltaY: -100 }))`,
      )
      await pause(200)
      assert.equal((await camera())[1] !== was, zooms, words)
    }
    await b.tap('[aria-label="Fit the whole map"]')
    await pause()

    // The pane slides away and the map's buttons with it, as its own button fades in with the count.
    await tick(b, 'In use')
    await noted(b, `2 of ${total}`)
    const EDGES = `const at = (css) => document.querySelector(css)?.getBoundingClientRect().x; return { x: at('.m-sidepane--left'), y: at('.m-topology__tools') }`
    const edge = Number(await value(b, `${FILTERS}.getBoundingClientRect().x`))
    const tools = Number(
      await value(
        b,
        "document.querySelector('.m-topology__tools').getBoundingClientRect().x",
      ),
    )
    const wide = 17 * 16
    const away = await slides(
      b,
      async () => await b.tap('[aria-label="Hide the filters"]'),
      3_000,
      EDGES,
    )
    slid(away, 'x', [edge, edge - wide], 'the filters, going')
    slid(away, 'y', [tools, tools - wide], 'the buttons beside them')
    await holds(
      b,
      `${BUTTON}?.ariaLabel === 'Filters, 1 active' && document.activeElement === ${BUTTON}`,
      'the button, its count and the focus',
    )
    await pause()
    await tidy(b, 'the filters closed')
    await b.shot('topology-filters-closed.png')
    const back = await slides(
      b,
      async () => await b.tap('.m-topology__open'),
      3_000,
      EDGES,
    )
    slid(back, 'x', [edge - wide, edge], 'the filters, coming')
    await holds(b, `${BUTTON} == null`, 'no button beside an open pane')
    await press(b, 'Clear', '.m-topology__note')
    await pause()

    // At its own speed.
    await b.command('startRecording', 'topology-filters-wide')
    await pause(700)
    await tick(b, 'In use')
    await pause(1_500)
    await press(b, 'Clear', '.m-topology__note')
    await pause(1_200)
    await tick(b, 'Keep the rest, faint')
    await tick(b, 'In use')
    await pause(1_300)
    await press(b, 'Clear', '.m-topology__note')
    await tick(b, 'Keep the rest, faint')
    await pause(900)
    await tick(b, 'Spotlight the selection')
    await b.script(`${object(node)}.click()`)
    await pause(1_500)
    await b.tap('.m-sidepane--right [aria-label="Close"]')
    await tick(b, 'Spotlight the selection')
    await pause(900)
    await tick(b, 'State in words')
    await pause(1_200)
    await press(b, 'Node platform', '.m-filters')
    await pause(900)
    await b.tap('[aria-label="Hide the filters"]')
    await pause(1_300)
    await b.command('stopRecording')

    // Without room for both, one pane closes as the other opens.
    const medium = await signedIn('topology-t5-medium', c.master, '768x900')
    await medium.open('/topology')
    await drawn(medium)
    assert.equal(
      await value(medium, `${FILTERS} == null && ${BUTTON} != null`),
      'true',
      'closed at first',
    )
    await medium.command('startRecording', 'topology-filters-medium')
    await pause(600)
    await medium.tap('.m-topology__open')
    await holds(medium, `${FILTERS} != null`, 'the filters')
    await pause(900)
    await medium.script(`${object(robot)}.click()`)
    await holds(medium, `${FILTERS} == null && ${PANE} != null`, 'one of them')
    await pause(1_000)
    await tidy(medium, 'beside the details, which took the filters’ place')
    const spot = await middle(medium, robot)
    const limit = Number(
      await value(medium, `${PANE}.getBoundingClientRect().left`),
    )
    assert(spot.x < limit, `${spot.x} is in view, left of ${limit}`)
    // The banner keeps its words: under the button, and not a column of letters.
    const [buttonEnds, top, height] = JSON.parse(
      await value(
        medium,
        `JSON.stringify((() => { const at = document.querySelector('.m-banners').getBoundingClientRect(); return [${BUTTON}.getBoundingClientRect().bottom, at.top, at.height] })())`,
      ),
    ) as [number, number, number]
    assert(top >= buttonEnds, `${top} is under the button, ${buttonEnds}`)
    assert(height < 130, `the banner is ${height} px high`)
    await medium.tap('.m-topology__open')
    await holds(medium, `${FILTERS} != null && ${PANE} == null`, 'the other')
    await pause(1_000)
    await tidy(medium, 'beside the filters, which took the details’ place')
    await medium.command('stopRecording')

    // A phone: the icon alone, and the app's sheet.
    const narrow = await signedIn('topology-t5-narrow', c.master, '390x844')
    await narrow.open('/topology')
    await drawn(narrow)
    assert.equal(
      await value(
        narrow,
        `${BUTTON}.querySelector('.m-icon').nextSibling.nodeType === 1 && ${BUTTON}.getBoundingClientRect().top >= document.querySelector('.m-banners').getBoundingClientRect().bottom`,
      ),
      'true',
      'no word, and under the banners',
    )
    await narrow.command('startRecording', 'topology-filters-narrow')
    await pause(600)
    await narrow.tap('.m-topology__open')
    await holds(
      narrow,
      "document.querySelector('dialog[open] .m-filters') != null",
      'the sheet',
    )
    await pause(900)
    assert.equal(
      await value(
        narrow,
        "getComputedStyle(document.querySelector('dialog[open] .m-formsheet'), '::before').height",
      ),
      '5px',
      'its grabber is whole',
    )
    await tick(narrow, 'In use')
    const shows = (words: string): string =>
      `[...document.querySelectorAll('dialog[open] .m-formsheet__foot .m-btn--primary .m-arrive')].at(0)?.textContent === '${words}'`
    await holds(narrow, shows('Show 2'), 'how many')
    await pause(700)
    await narrow.shot('topology-filters-narrow.png')
    await narrow.tap('dialog[open] .m-formsheet__foot .m-btn--primary')
    await holds(
      narrow,
      `document.querySelector('dialog') == null && document.activeElement === ${BUTTON}`,
      'closed, the focus back on the button',
    )
    await noted(narrow, `2 of ${total}`)
    await pause(1_000)
    await narrow.command('stopRecording')
    await tidy(narrow, 'on a phone')
    for (const [name, page] of [
      ['a phone', narrow],
      ['a small window', medium],
    ] as const) {
      if (page === narrow) await page.tap('.m-topology__open')
      await page.script("document.documentElement.style.fontSize = '200%'")
      await pause()
      assert.equal(
        await value(
          page,
          "(() => { const body = document.querySelector('dialog[open] .m-formsheet__body, .m-sidepane--left .m-sidepane__body'); return document.documentElement.scrollWidth <= innerWidth && body.scrollWidth <= body.clientWidth })()",
        ),
        'true',
        `text at 200% on ${name}`,
      )
    }
    joinRecordings(
      [
        'topology-filters-wide',
        'topology-filters-medium',
        'topology-filters-narrow',
      ],
      'topology-filters-motion.mp4',
      { w: 1440, h: 900 },
    )
  })

  it('T6 a cluster of 300 objects stays as smooth, next to one of 50', async () => {
    const { c, devices, list, mesh } = await wholeCluster('t6')
    trust(wrapper, [c.master])
    const nodes = [mesh('example-mac'), mesh('example-linux')]
    const b = await signedIn('topology-t6', c.master, '1440x900')
    /** What each scripted move costs: every frame's length and the script run in it. */
    const MOVES: Record<string, { frames: number; act: string }> = {
      pan: {
        frames: 90,
        act: `if (n === 0) send(map, 'pointerdown', 0); else if (n === 89) send(window, 'pointerup', 0); else send(window, 'pointermove', 90 * Math.sin(n / 14))`,
      },
      zoom: {
        frames: 90,
        act: `map.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, clientX: middle, clientY: 500, deltaY: n % 30 < 15 ? -3 : 3 }))`,
      },
      fold: {
        frames: 60,
        act: `if (n % 30 === 0) document.querySelector('[data-fold^="node:"]').click()`,
      },
      filter: {
        frames: 60,
        act: `if (n % 30 === 0) [...document.querySelectorAll('.m-filters label')].find((e) => e.textContent.startsWith('In use')).querySelector('input').click()`,
      },
    }
    const median = (list: number[]): number =>
      [...list].sort((x, y) => x - y)[Math.floor(list.length / 2)]!
    const mean = (list: number[]): number =>
      list.reduce((x, y) => x + y, 0) / list.length
    type Cost = Record<string, { frame: number[]; script: number[] }>
    const cost: Record<number, Cost> = { 50: {}, 300: {} }
    const views: Record<number, number> = {}
    for (const size of [50, 300, 50, 300, 50, 300]) {
      // What the cluster has without them is the same for both.
      devices.length = 0
      list()
      await b.open('/topology')
      await drawn(b)
      const own = (await ids(b)).length
      for (let n = own; n < size; n++)
        devices.push(
          phone(
            `phone-${n}`,
            nodes[n % 2]!,
            n % 5 === 0 ? { lease: lease() } : {},
          ),
        )
      list()
      await b.open('/topology')
      await drawn(b)
      await holds(
        b,
        `document.querySelectorAll('[data-object]').length === ${size}`,
        `${size} objects`,
      )
      await b.script(`
        window.masonFrame = requestAnimationFrame.bind(window)
        window.masonSpent = 0
        window.requestAnimationFrame = (draw) => window.masonFrame((at) => { const from = performance.now(); draw(at); window.masonSpent += performance.now() - from })`)
      await pause(1_000)
      views[size] = Number(
        await value(
          b,
          `[...document.querySelectorAll('[data-object]')].filter((e) => { const r = e.getBoundingClientRect(); return r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight }).length`,
        ),
      )
      for (const [name, { frames, act }] of Object.entries(MOVES)) {
        await b.script(`
          const map = ${MAP}
          const middle = 900
          const send = (on, type, by) => on.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: middle + by, clientY: 850 }))
          const state = { done: false, frame: [], script: [] }
          window.masonCost = state
          let n = 0
          let last
          const step = (at) => {
            if (last != null) { state.frame.push(at - last); state.script.push(window.masonSpent) }
            last = at
            window.masonSpent = 0
            if (n >= ${frames}) { state.done = true; return }
            const from = performance.now()
            ${act}
            window.masonSpent += performance.now() - from
            n += 1
            window.masonFrame(step)
          }
          window.masonFrame(step)`)
        await holds(b, 'window.masonCost.done', `${name} at ${size}`)
        const taken = JSON.parse(
          await value(b, 'JSON.stringify(window.masonCost)'),
        ) as { frame: number[]; script: number[] }
        const sum = (cost[size]![name] ??= { frame: [], script: [] })
        sum.frame.push(...taken.frame)
        sum.script.push(...taken.script)
        await pause(600)
      }
    }
    const grows = views[300]! / views[50]!
    const rows = Object.keys(MOVES).map((name) => {
      const [few, many] = [cost[50]![name]!, cost[300]![name]!]
      return {
        name,
        few: median(few.frame),
        many: median(many.frame),
        frame: median(many.frame) / median(few.frame),
        fewScript: mean(few.script),
        manyScript: mean(many.script),
        script: mean(many.script) / mean(few.script),
      }
    })
    writeFileSync(
      path.join(artifacts!, 'topology-scale.log'),
      [
        '# The Topology page at 50 and at 300 objects, on one machine in one run, three times each in turn',
        `# In view: ${views[50]} and ${views[300]} objects, ${grows.toFixed(2)} times as many`,
        '# The ratios decide: the frame at most 1.5 for pan and zoom, the script at most as the objects in view',
        'move\tframe_50_ms\tframe_300_ms\tframe_ratio\tscript_50_ms\tscript_300_ms\tscript_ratio',
        ...rows.map((row) =>
          [
            row.name,
            row.few.toFixed(1),
            row.many.toFixed(1),
            row.frame.toFixed(2),
            row.fewScript.toFixed(2),
            row.manyScript.toFixed(2),
            row.script.toFixed(2),
          ].join('\t'),
        ),
        '',
      ].join('\n'),
    )
    for (const row of rows) {
      if (row.name !== 'pan' && row.name !== 'zoom') continue
      assert(row.frame <= 1.5, `${row.name}: a frame is ${row.frame} times`)
      assert(row.script <= grows, `${row.name}: the script ${row.script} times`)
    }
  })
})
