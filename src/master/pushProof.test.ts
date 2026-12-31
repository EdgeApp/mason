// E10: a real cloud budget pop-up from macOS, with Mason's window closed. It
// goes out through Google's push service and comes back to the installed
// Google Chrome, in a new empty profile. Run it compiled and alone, on a Mac
// that is unlocked and in no Focus, with Google Chrome quit:
//
//   MASON_PUSH_PROOF=1 MASON_TEST_ROOT=<scratch> MASON_ARTIFACTS=<dir> \
//     node_modules/.bin/mocha lib/master/pushProof.test.js
//
// Its master is its own, on plain HTTP at 127.0.0.1, which a browser trusts
// without a certificate; its spend is rows, so nothing is bought. It never
// quits a Chrome that is already running: it stops and says so. A person
// clicks the first pop-up, within 2 minutes; without the click the rest still
// stands. With no window at all Chrome on macOS holds a pop-up until it has
// one again, which the 95% one shows. Saves popup-window-closed.log and popup-window-closed.png (the top
// right corner of the screen alone), which somebody looks at before keeping.
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { once } from 'node:events'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { WebSocket } from 'ws'
import { monthStart } from './machines/spend.js'
import { localOperator } from './roles.js'
import { PUSH_WORKER_PATH } from '../shared/api/push.js'
import { BUDGET_PATH } from '../shared/routes.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { FakeCloud } from '../test/fakeCloud.js'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
/** How long a person has to click the pop-up. */
const CLICK_MS = 120_000
const sleep = async (ms: number): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, ms))

interface Target {
  targetId: string
  type: string
  url: string
}

/** Chrome's DevTools over one socket, a session per target. */
class DevTools {
  private next = 0
  private readonly waiting = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >()

  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data: Buffer) => {
      const reply = JSON.parse(data.toString()) as {
        id?: number
        result?: unknown
        error?: { message: string }
      }
      const waiter = this.waiting.get(reply.id ?? -1)
      if (waiter == null) return
      this.waiting.delete(reply.id!)
      if (reply.error == null) waiter.resolve(reply.result)
      else waiter.reject(new Error(reply.error.message))
    })
    socket.on('close', () => {
      for (const { reject } of this.waiting.values())
        reject(new Error('Chrome closed its DevTools'))
      this.waiting.clear()
    })
  }

  static async connect(url: string): Promise<DevTools> {
    const socket = new WebSocket(url)
    await once(socket, 'open')
    return new DevTools(socket)
  }

  async send<T = unknown>(
    method: string,
    params: object = {},
    sessionId?: string,
  ): Promise<T> {
    const id = ++this.next
    return await new Promise<T>((resolve, reject) => {
      this.waiting.set(id, {
        resolve: resolve as (result: unknown) => void,
        reject,
      })
      this.socket.send(JSON.stringify({ id, method, params, sessionId }))
    })
  }

  async targets(type: string): Promise<Target[]> {
    const { targetInfos } = await this.send<{ targetInfos: Target[] }>(
      'Target.getTargets',
    )
    return targetInfos.filter((target) => target.type === type)
  }

  async attach({ targetId }: Target): Promise<string> {
    const { sessionId } = await this.send<{ sessionId: string }>(
      'Target.attachToTarget',
      { targetId, flatten: true },
    )
    return sessionId
  }

  /** What an expression comes to in a target, its promise awaited. */
  async evaluate<T>(sessionId: string, expression: string): Promise<T> {
    const { result, exceptionDetails } = await this.send<{
      result: { value: T }
      exceptionDetails?: { text: string; exception?: { description?: string } }
    }>(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      },
      sessionId,
    )
    if (exceptionDetails != null)
      throw new Error(
        exceptionDetails.exception?.description ?? exceptionDetails.text,
      )
    return result.value
  }

  close(): void {
    this.socket.close()
  }
}

/** Waits until `check` gives something, or fails saying what did not happen. */
async function until<T>(
  check: () => T | undefined | false | Promise<T | undefined | false>,
  ms: number,
  what: string,
): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const found = await check()
    if (found != null && found !== false) return found
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`)
    await sleep(200)
  }
}

describe('E10 a real pop-up from macOS with Mason’s window closed', function () {
  this.timeout(900_000)
  const enabled = process.env.MASON_PUSH_PROOF === '1'
  const parent = process.env.MASON_TEST_ROOT
  const artifacts = process.env.MASON_ARTIFACTS
  let root = ''
  let c: Cluster | undefined
  let chrome: ChildProcess | undefined
  let devTools: DevTools | undefined
  let log = ''
  const say = (line: string): void => appendFileSync(log, `${line}\n`)

  /** What Google's push service answered: undici tells of each response. */
  const answered = (message: unknown): void => {
    const { request, response } = message as {
      request: { method: string; origin: string | URL }
      response: { statusCode: number }
    }
    const { host, hostname } = new URL(request.origin)
    if (request.method === 'POST' && hostname !== '127.0.0.1')
      say(`$ POST https://${host}/…\n  ${response.statusCode}`)
  }

  before(function () {
    if (!enabled) return this.skip()
    assert(parent && artifacts, 'MASON_TEST_ROOT and MASON_ARTIFACTS')
    assert.equal(process.platform, 'darwin', 'macOS shows the pop-up')
    let running = ''
    try {
      running = execFileSync('pgrep', ['-x', 'Google Chrome']).toString()
    } catch {
      // None is.
    }
    assert.equal(
      running,
      '',
      'Google Chrome is running. macOS would treat both as one app, so quit it yourself (Cmd-Q) and run this again.',
    )
    root = mkdtempSync(path.join(realpathSync(parent), 'push-proof-'))
    log = path.join(artifacts, 'popup-window-closed.log')
    writeFileSync(log, '')
    subscribe('undici:request:headers', answered)
  })
  after(async () => {
    unsubscribe('undici:request:headers', answered)
    devTools?.close()
    if (
      chrome != null &&
      chrome.exitCode == null &&
      chrome.signalCode == null
    ) {
      const gone = once(chrome, 'exit')
      chrome.kill('SIGTERM')
      await gone
    }
    await c?.close()
    if (root !== '')
      rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  it('shows 80% with Mason’s window closed, whose click opens the budget’s page, and 95% once Chrome has a window again', async () => {
    const locked = /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(
      execFileSync('ioreg', ['-n', 'Root', '-d1']).toString(),
    )
    const cloud = new FakeCloud(root)
    c = await cluster(path.join(root, 'cluster'), {
      master: { webPlain: true },
      masterOptions: { cloud: { tickMs: 500, provider: () => cloud } },
    })
    const master = c.master.master!
    const { origin } = new URL(c.master.web!.url)
    assert.match(origin, /^http:\/\/127\.0\.0\.1:/)
    const { db } = master.database
    let machines = 0
    /** A test machine, long gone, that cost `dollars` this month. */
    const spend = (dollars: number): void => {
      const now = master.database.now()
      const start = monthStart(now)
      const end = start + Math.ceil((now - start) / 2)
      db.prepare(
        `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,created_at,expires_at,destroyed_at)
         VALUES(?,'key:k1','budget','[]','{}','ubuntu','24.04','x64','digitalocean','do','nyc3','s-4vcpu-8gb',4,8,160,?,'{}','inbound','','','destroyed',?,?,?)`,
      ).run(
        `tm-proof-${machines++}`,
        dollars / ((end - start) / 3_600_000),
        start,
        end,
        end,
      )
    }
    await master.settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'do',
          name: 'do',
          provider: 'digitalocean',
          key: 'dop_v1_' + 'a'.repeat(64),
        },
      ],
    })
    // Not the cluster's own call, which pins a certificate this has none of.
    const budget = await fetch(`${origin}/api/v2/settings/cloud/budget`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${master.keys.create(localOperator, { name: 'proof', role: 'admin' }).token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ monthlyBudget: 100 }),
    })
    assert.equal(budget.status, 200, await budget.text())
    spend(70)
    await master.pools.tick()
    say('$ a master of its own, a $100 monthly budget, $70 spent')

    // Chrome, with a window, an empty profile and no keychain of the Mac's.
    const profile = path.join(root, 'chrome')
    // The site's permission is in the profile, as after a person's Allow. One
    // granted through DevTools is gone once Chrome unloads the profile, and
    // the pop-up with it.
    mkdirSync(path.join(profile, 'Default'), { recursive: true })
    writeFileSync(
      path.join(profile, 'Default', 'Preferences'),
      JSON.stringify({
        profile: {
          content_settings: {
            exceptions: { notifications: { [`${origin},*`]: { setting: 1 } } },
          },
        },
      }),
    )
    chrome = spawn(
      CHROME,
      [
        `--user-data-dir=${profile}`,
        '--use-mock-keychain',
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-port=0',
        '--window-size=1200,900',
        `${origin}/sign-in`,
      ],
      { stdio: 'ignore' },
    )
    const portFile = path.join(profile, 'DevToolsActivePort')
    const [port, socketPath] = await until(
      () => {
        if (!existsSync(portFile)) return
        const lines = readFileSync(portFile, 'utf8').split('\n')
        return lines.length >= 2 && lines
      },
      60_000,
      'Chrome’s DevTools',
    )
    const tools = await DevTools.connect(`ws://127.0.0.1:${port}${socketPath}`)
    devTools = tools
    /** Chrome's tabs at the master. */
    const tabs = async (): Promise<Target[]> =>
      (await tools.targets('page')).filter(({ url }) => url.startsWith(origin))
    const tab = await until(
      async () => (await tabs())[0],
      60_000,
      'the sign-in page',
    )
    const page = await tools.attach(tab)
    const holds = async (expression: string, what: string): Promise<void> => {
      await until(
        async () =>
          await tools
            .evaluate<boolean>(page, `Boolean(${expression})`)
            .catch(() => false),
        60_000,
        what,
      )
    }
    const type = async (id: string, text: string): Promise<void> => {
      await tools.evaluate(page, `document.getElementById('${id}').focus()`)
      await tools.send('Input.insertText', { text }, page)
    }
    await holds("document.getElementById('sign-in-password')", 'the form')
    await type('sign-in-username', 'paul')
    await type('sign-in-password', 'Correct-Horse-9')
    await tools.evaluate(
      page,
      `document.querySelector('form[name="sign-in"] button[type="submit"]').click()`,
    )
    await holds("location.pathname !== '/sign-in'", 'signed in')
    await tools.send('Page.navigate', { url: `${origin}/account` }, page)
    const card = `[...document.querySelectorAll('.m-account .m-card')].find((e) => e.querySelector('h2')?.textContent === 'Pop-up notifications')`
    const says = (text: string): string =>
      `${card}?.textContent.includes(${JSON.stringify(text)})`
    const press = async (): Promise<void> => {
      await tools.evaluate(
        page,
        `[...${card}.querySelectorAll('button')].find((e) => e.textContent.includes('Turn on pop-ups')).click()`,
      )
    }
    await holds(says('Turn on pop-ups'), 'the card')
    await press()
    // A new profile's first subscription can outlast the card's 30 seconds.
    const NO_ANSWER = 'push service did not answer'
    await holds(`${says('On in this browser.')} || ${says(NO_ANSWER)}`, 'On')
    if (await tools.evaluate<boolean>(page, says(NO_ANSWER))) {
      say('$ Turn on pop-ups\n  the push service took over 30 seconds')
      await press()
      await holds(says('On in this browser.'), 'On at the second press')
    }
    say('$ Turn on pop-ups\n  On in this browser.')
    const width = await tools.evaluate<number>(page, 'screen.width')

    /** Closes Mason's tabs, or every window, and sees that Chrome still runs. */
    const close = async (which: 'Mason’s' | 'every'): Promise<void> => {
      const closing =
        which === 'every' ? await tools.targets('page') : await tabs()
      for (const { targetId } of closing)
        await tools.send('Target.closeTarget', { targetId })
      const left = await until(
        async () => {
          const pages = await tools.targets('page')
          if (pages.some(({ url }) => url.startsWith(origin))) return
          if (which === 'every' && pages.length > 0) return
          return pages.map(({ url }) => url).join(', ') || 'none'
        },
        15_000,
        'the windows closed',
      )
      assert.equal(chrome!.exitCode, null, 'Chrome still runs')
      say(
        `$ close ${which} window${which === 'every' ? '' : 's'}\n  Chrome runs, its open pages: ${left}`,
      )
    }
    const openBlank = async (): Promise<void> => {
      await tools.send('Target.createTarget', {
        url: 'about:blank',
        newWindow: true,
      })
    }
    /** What the worker has on the screen, read in the worker itself. */
    const notifications = async (): Promise<
      Array<{ title: string; body: string }>
    > => {
      const worker = (await tools.targets('service_worker')).find(
        ({ url }) => url === origin + PUSH_WORKER_PATH,
      )
      if (worker == null) return []
      const session = await tools.attach(worker)
      return await tools.evaluate(
        session,
        'registration.getNotifications().then((all) => all.map(({ title, body }) => ({ title, body })))',
      )
    }
    const state = (occasion: string): string | undefined =>
      db
        .prepare('SELECT state FROM push_deliveries WHERE occasion LIKE ?')
        .get(`%${occasion}`)?.state as string | undefined

    /** Spends past a threshold, and waits for the push service's answer. */
    const pass = async (dollars: number, level: number): Promise<void> => {
      spend(dollars)
      say(`$ $${dollars} more spent: ${level}% is passed`)
      await master.pools.tick()
      await until(() => state(String(level)) === 'sent', 60_000, 'the 201')
    }
    /** Waits for a threshold's notification, the only one there is. */
    const shows = async (level: number): Promise<void> => {
      const shown = await until(
        async () => {
          const all = await notifications()
          return all.some(({ body }) => body.includes(`${level}%`)) && all
        },
        60_000,
        `the ${level}% notification`,
      )
      assert.equal(shown.length, 1, 'one, in the last one’s place')
      say(
        `$ the browser’s notifications\n  ${shown[0]!.title}: ${shown[0]!.body}`,
      )
      assert.deepEqual(await tabs(), [], 'and no page of Mason is open')
    }

    // 1. Mason's window closed, another one open.
    await openBlank()
    await close('Mason’s')
    await pass(15, 80)
    await shows(80)
    if (locked) say('  The screen is locked: no picture, and nobody to click.')
    else {
      await sleep(1000)
      // Only the corner, so nothing else on the screen is in it.
      execFileSync('screencapture', [
        '-x',
        '-R',
        `${width - 400},0,400,180`,
        path.join(artifacts!, 'popup-window-closed.png'),
      ])
      process.stdout.write('Click the pop-up now, within 2 minutes.\n')
      const opened = await until(
        async () => (await tabs())[0],
        CLICK_MS,
        'a click',
      ).catch(() => undefined)
      if (opened == null) say('  Nobody clicked it within 2 minutes.')
      else {
        const session = await tools.attach(opened)
        const at = await until(
          async () =>
            await tools
              .evaluate<string>(
                session,
                "document.querySelector('h1, #sign-in-username') && location.pathname",
              )
              .catch(() => undefined),
          60_000,
          'the page it opens',
        )
        say(`$ click the pop-up\n  opened ${at}`)
        assert.equal(at, BUDGET_PATH, 'the budget’s page, still signed in')
      }
    }

    // 2. No window at all: Chrome on macOS unloads its profile with the last
    // one, and shows what came meanwhile when it next has a window.
    await close('every')
    await pass(10, 95)
    await sleep(10_000)
    assert.deepEqual(
      await tools.targets('service_worker'),
      [],
      'Chrome runs no worker without a window',
    )
    say('  10 seconds later: not shown, for Chrome has no window')
    await openBlank()
    say('$ open an empty window')
    await shows(95)
    assert.equal(
      db
        .prepare("SELECT COUNT(*) AS n FROM push_deliveries WHERE state='sent'")
        .get()!.n,
      2,
    )
  })
})
