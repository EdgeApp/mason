import assert from 'node:assert/strict'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, it } from 'mocha'
import type { Role } from '../../../shared/permissions.js'
import { PUSH_STORE, SUBSCRIBE_MS } from '../../push/pushClient.js'
import { openAccount } from '../../test/people.js'
import {
  FakePushBrowser,
  FakePushMaster,
  holdTimers,
  KEY,
} from '../../test/push.js'
import { until } from '../../test/render.js'

const OFF =
  'Your computer can show Mason’s cloud budget warnings, even with Mason’s window closed.'
const BLOCKED =
  'This browser blocks notifications from Mason. Allow them in its settings for this site.'
const CERTIFICATE =
  'Pop-ups need a certificate this browser trusts, and this master’s is not. An administrator can give the master one with --web-cert and --web-key.'
const NOT_ALLOWED = 'The browser was not allowed to show them yet.'
const HELP =
  'Shown at 80%, 95% and 100% of the month’s budget, and at 50% in its first ten days. The browser must be running, and Chrome on a Mac needs a window open. If none shows, check the computer’s own notification settings.'

describe('U17 Pop-up notifications on Your account', () => {
  let browser: FakePushBrowser
  let master: FakePushMaster
  beforeEach(() => {
    localStorage.clear()
    browser = new FakePushBrowser().install()
    master = new FakePushMaster()
  })
  afterEach(() => {
    cleanup()
    browser.restore()
    localStorage.clear()
  })
  const open = (
    role: Role = 'admin',
    node: 'master' | 'host' = 'master',
  ): ReturnType<typeof openAccount> =>
    openAccount({}, node, role, master.replies)
  const card = (): HTMLElement =>
    screen.getByRole('region', { name: 'Pop-up notifications' })
  const says = async (text: string | RegExp): Promise<HTMLElement> => {
    await screen.findByRole('region', { name: 'Pop-up notifications' })
    return await within(card()).findByText(text)
  }
  const button = (name: string): HTMLButtonElement =>
    within(card()).getByRole('button', { name }) as HTMLButtonElement
  /** The one group that holds the state's text and button. */
  const group = (): Element => card().querySelector('.m-resize > .m-arrive')!
  const noButton = (): void =>
    assert.equal(within(card()).queryByRole('button'), null)
  const focused = async (find: () => Element | null): Promise<void> =>
    await until(() => document.activeElement === find(), 'the focus')

  it('goes from checking to Off to On and back, the focus staying in the card', async () => {
    open('manager')
    await screen.findByRole('status', { name: 'Checking this browser' })
    // Between Appearance and Sign-in.
    const names = [...document.querySelectorAll('.m-account h2')].map(
      (e) => e.textContent,
    )
    assert.deepEqual(names.slice(-3), [
      'Appearance',
      'Pop-up notifications',
      'Sign-in',
    ])
    await says(OFF)
    const help = await says(HELP)
    assert(help.closest('.m-grow[data-open]') != null)
    assert(!browser.calls.includes('ask'), 'nothing asked before a press')
    const off = group()
    const press = button('Turn on pop-ups')
    let answer: () => void = () => undefined
    browser.service = async (): Promise<void> =>
      await new Promise<void>((resolve) => {
        answer = resolve
      })
    press.focus()
    fireEvent.click(press)
    // Asked in the press itself, with nothing awaited before it.
    assert.equal(browser.calls.at(-1), 'ask')
    await until(() => browser.calls.at(-1) === 'subscribe', 'subscribing')
    assert.equal(group(), off, 'Asking is Off’s own group')
    assert.equal(button('Turn on pop-ups'), press)
    assert.equal(press.getAttribute('aria-busy'), 'true')
    // A second press while it asks does nothing.
    fireEvent.click(press)
    answer()
    await says('On in this browser.')
    assert.equal(browser.calls.filter((call) => call === 'ask').length, 1)
    assert.notEqual(group(), off)
    assert.equal(master.rows.size, 1)
    await focused(() => button('Turn off'))
    fireEvent.click(button('Turn off'))
    await says(OFF)
    await focused(() => button('Turn on pop-ups'))
    assert.equal(master.rows.size, 0)
  })

  it('is On at the next load without a press, sent once more', async () => {
    browser.permission = 'granted'
    browser.subscription = browser.subscribed(KEY)
    localStorage.setItem(
      PUSH_STORE,
      JSON.stringify({ accountId: 1, publicKey: KEY }),
    )
    open()
    await says('On in this browser.')
    assert(!browser.calls.includes('subscribe'))
    assert.equal(master.requests.filter((m) => m === 'PUT').length, 1)
  })

  it('is Off, not On, when the push service dropped this browser and it can get no new address', async () => {
    browser.permission = 'granted'
    browser.subscription = browser.subscribed(KEY)
    localStorage.setItem(
      PUSH_STORE,
      JSON.stringify({ accountId: 1, publicKey: KEY }),
    )
    master.gone.add('all')
    open()
    await says(OFF)
    fireEvent.click(button('Turn on pop-ups'))
    await says('Subscribe again')
    master.gone.clear()
    fireEvent.click(button('Turn on pop-ups'))
    await says('On in this browser.')
    assert.equal(master.rows.size, 1)
  })

  it('is absent, with no request, for a developer and on a host', async () => {
    for (const [role, node] of [
      ['developer', 'master'],
      ['admin', 'host'],
    ] as const) {
      open(role, node)
      await screen.findByLabelText('Full name')
      screen.getByText(
        'Your name and email addresses, how you sign in, and how Mason looks.',
      )
      assert.equal(screen.queryByText('Pop-up notifications'), null)
      assert.deepEqual([master.requests, browser.calls], [[], []])
      cleanup()
    }
  })

  it('says so when the question was closed, until the next press', async () => {
    browser.answer = 'default'
    open()
    await says(OFF)
    const off = group()
    fireEvent.click(button('Turn on pop-ups'))
    const line = await says(NOT_ALLOWED)
    assert(line.closest('.m-grow[data-open]') != null)
    assert.equal(group(), off)
    browser.answer = 'granted'
    fireEvent.click(button('Turn on pop-ups'))
    await says('On in this browser.')
    assert.equal(within(card()).queryByText(NOT_ALLOWED), null)
  })

  it('is Blocked after a refusal, with the focus on its text, and Off once allowed again', async () => {
    browser.answer = 'denied'
    open()
    await says(OFF)
    button('Turn on pop-ups').focus()
    fireEvent.click(button('Turn on pop-ups'))
    const text = await says(BLOCKED)
    noButton()
    assert.equal(within(card()).queryByText(HELP), null)
    await focused(() => text)
    browser.change('default')
    await says(OFF)
    // Where the browser tells of no change, the window's focus is looked at.
    browser.change('denied', false)
    window.dispatchEvent(new window.Event('focus'))
    await says(BLOCKED)
    browser.change('granted', false)
    window.dispatchEvent(new window.Event('focus'))
    await says(OFF)
  })

  it('says what a failed turn-on met, and collapses it at the next press; a turn-off the master misses is Off all the same', async () => {
    open()
    await says(OFF)
    const off = group()
    master.fail = 500
    fireEvent.click(button('Turn on pop-ups'))
    const reason = await says('The master is busy')
    assert(reason.closest('.m-grow[data-open]') != null)
    assert.equal(group(), off)
    fireEvent.click(button('Turn on pop-ups'))
    await says('On in this browser.')
    assert.equal(within(card()).queryByText('The master is busy'), null)
    master.fail = 500
    fireEvent.click(button('Turn off'))
    await says(OFF)
    assert.equal(within(card()).queryByText('The master is busy'), null)
    assert.equal(browser.subscription, null)
  })

  it('says after 30 seconds that the push service did not answer', async () => {
    const timers = holdTimers(SUBSCRIBE_MS)
    try {
      open()
      await says(OFF)
      browser.service = async (): Promise<void> =>
        await new Promise(() => undefined)
      fireEvent.click(button('Turn on pop-ups'))
      await until(() => browser.calls.at(-1) === 'subscribe', 'subscribing')
      timers.fire()
      await says(
        'This browser’s push service did not answer. Check that this network lets the browser reach it, then try again.',
      )
      assert.equal(button('Turn on pop-ups').getAttribute('aria-busy'), null)
    } finally {
      timers.restore()
    }
  })

  it('offers Retry when the key or the worker cannot be had, and then is Off', async () => {
    const app = open()
    await says(OFF)
    cleanup()
    for (const failing of ['key', 'worker']) {
      const route = '/api/v2/push'
      const good = master.replies[route]
      if (failing === 'key')
        master.replies[route] = { status: 503, body: { error: 'Starting' } }
      else browser.registerError = new Error('Starting')
      const page = open()
      await says('Starting')
      const retry = button('Retry')
      retry.focus()
      let answer: () => void = () => undefined
      page.node.set(route, async (url: string, init: RequestInit) => {
        await new Promise<void>((resolve) => {
          answer = resolve
        })
        return (good as (url: string, init: RequestInit) => Response)(url, init)
      })
      browser.registerError = undefined
      fireEvent.click(retry)
      await until(() => retry.getAttribute('aria-busy') === 'true', 'busy')
      await until(() => page.node.requests.at(-1) === `GET ${route}`, 'asked')
      answer()
      await says(OFF)
      await focused(() => button('Turn on pop-ups'))
      master.replies[route] = good
      cleanup()
    }
    assert(app.left.length === 0)
  })

  it('names the certificate, and a browser with no push, without a button', async () => {
    browser.registerError = Object.assign(new Error('SSL'), {
      name: 'SecurityError',
    })
    open()
    await says(/^Pop-ups need a certificate/)
    assert.equal(group().textContent, CERTIFICATE)
    // Each option is whole on its line.
    assert.deepEqual(
      [...group().querySelectorAll('.m-account__option')].map(
        (option) => option.textContent,
      ),
      ['--web-cert', '--web-key'],
    )
    noButton()
    cleanup()

    browser.restore()
    master.requests.length = 0
    open()
    await says('This browser cannot show pop-ups from Mason.')
    noButton()
    assert.deepEqual(master.requests, [])
    cleanup()

    const iPad = 'On an iPhone or iPad, add Mason to the Home Screen'
    for (const [agent, touches] of [
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)', 5],
      ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5],
    ] as const) {
      browser.define(window.navigator, 'userAgent', agent)
      browser.define(window.navigator, 'maxTouchPoints', touches)
      open()
      await says(new RegExp(`^${iPad}`))
      noButton()
      cleanup()
    }
  })
})
