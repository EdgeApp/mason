// A physical phone on the Test devices page, in a real browser that the built
// mason CLI drives: what the end-to-end runs of a phone's restart share, over a
// stub phone (phoneRestart.e2e.test.ts) and over a real one
// (engine/e2e/phoneRestart.e2e.ts). It holds no test: its name keeps it out of
// the coverage, as fixtureRoots.test.ts's does.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

/** Waits until `check` holds. */
export const eventually = async (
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

export interface Browser {
  /** Runs one of the browser's commands, as `mason device <id> <command>`. */
  command: (...args: string[]) => Promise<string>
  /** Waits until an expression of the page is true. */
  until: (condition: string, label: string) => Promise<void>
  /** The whole window, once nothing on it moves. */
  shot: (file: string) => Promise<void>
  /** Ends the recording `name` and keeps it as `<file>`. */
  stopRecording: (name: string, file: string) => Promise<void>
  close: () => Promise<void>
}

/** Who signs in to which master, in which browser. */
export interface SignIn {
  /** The browser's name, and its daemon's. */
  name: string
  /** Where the built mason is, and the browser it starts. */
  bin: string
  chrome: string
  /** A directory for its files, and the one for what it leaves as proof. */
  root: string
  artifacts: string
  /** The master's address on this computer, and its certificate's pin. */
  url: string
  pin: string
  username: string
  password: string
}

/** A fresh Chrome of 1280×860 on a master's page, signed in. */
export const signIn = async (options: SignIn): Promise<Browser> => {
  const { name, bin, chrome, root, artifacts, username, password } = options
  const origin = options.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')
  const pin = options.pin.replace(/^sha256\/\//, '')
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
    ['password', password],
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
    stopRecording: async (recording, file): Promise<void> => {
      await command('stopRecording')
      const found = readdirSync(home, { recursive: true })
        .map(String)
        .find((entry) => path.basename(entry) === `${recording}.mp4`)
      assert(found != null, `no recording ${recording} under ${home}`)
      copyFileSync(path.join(home, found), path.join(artifacts, file))
    },
    close: async (): Promise<void> => {
      await mason('daemon', 'stop', '-n', name)
    },
  }
}

/** What a phone's row on Test devices shows and offers, and how a test uses it. */
export interface PhoneRow {
  /** Expressions of the page: the row, its button for an action, its recovery line, the open alert and the alert's confirming button. */
  row: string
  action: (name: string) => string
  LINE: string
  alert: string
  confirm: string
  /** Taps the element an expression of the page names, once it is there. */
  press: (b: Browser, element: string, label: string) => Promise<void>
  /** Opens the confirmation of a restart and checks what it says. */
  asks: (b: Browser, message: string) => Promise<void>
  /** Confirms it, and sees it close and the page say that the phone restarts. */
  confirms: (b: Browser) => Promise<void>
  /** Waits until the row has a text, and notes it. */
  says: (b: Browser, text: string) => Promise<void>
  /** Reads a number of the page in each of its frames until the function it answers is called, which fails unless the number moved through values between its first and last. */
  moving: (
    b: Browser,
    what: string,
    value: string,
  ) => Promise<() => Promise<void>>
  /** The height of what grows and collapses around an element. */
  height: (element: string) => string
}

/** How many elements were tapped: each gets a mark of its own. */
let pressed = 0

/** The row of the phone with this serial and name; `note` takes what was seen. */
export const phoneRow = (
  serial: string,
  name: string,
  note: (line: string) => unknown,
): PhoneRow => {
  const row = `document.querySelector('[data-device^="${serial}@"]')`
  const alert = 'document.querySelector(\'dialog[open][role="alertdialog"]\')'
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
  const action = (act: string): string =>
    `${row}?.querySelector('[data-action="${act}"]')`
  const confirm = `${alert}?.querySelector('.m-alert__actions .m-btn:last-child')`
  const asks = async (b: Browser, message: string): Promise<void> => {
    await press(b, action('restart'), 'Restart')
    await b.until(
      `${alert}?.querySelector('h2').textContent === ${JSON.stringify(`Restart ${name}?`)} && ${alert}.querySelector('p').textContent === ${JSON.stringify(message)}`,
      `the confirmation: ${message}`,
    )
    note(`asked: ${message}`)
  }
  const confirms = async (b: Browser): Promise<void> => {
    await press(b, confirm, 'the confirmation’s Restart')
    await b.until(
      `${alert} == null && document.body.textContent.includes('Restarting ${name}')`,
      'the toast, the confirmation closed',
    )
  }
  const says = async (b: Browser, text: string): Promise<void> => {
    await b.until(`${row}?.textContent.includes(${JSON.stringify(text)})`, text)
    note(`the row: ${text}`)
  }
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
  return {
    row,
    action,
    LINE,
    alert,
    confirm,
    press,
    asks,
    confirms,
    says,
    moving,
    height,
  }
}
