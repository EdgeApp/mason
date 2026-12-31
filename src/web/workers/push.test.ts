import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import { BUDGET_PATH } from '../../shared/routes.js'
import { serve, type PushScope, type PushTab } from './push.js'

const ORIGIN = 'https://mason.test'

/** A service worker's scope that records what the worker does. */
class FakeScope implements PushScope {
  readonly location = { origin: ORIGIN }
  readonly shown: Array<{ title: string; options: Record<string, unknown> }> =
    []
  readonly opened: string[] = []
  readonly focused: string[] = []
  readonly listeners = new Map<string, (event: unknown) => void>()
  matched: object | undefined
  skipped = 0
  tabs: string[] = []
  readonly registration = {
    showNotification: async (title: string, options: object): Promise<void> => {
      this.shown.push({ title, options: options as Record<string, unknown> })
    },
  }
  readonly clients = {
    matchAll: async (options: object): Promise<PushTab[]> => {
      this.matched = options
      return this.tabs.map((url) => ({
        url,
        focus: async () => this.focused.push(url),
      }))
    },
    openWindow: async (url: string): Promise<void> => {
      this.opened.push(url)
    },
  }
  skipWaiting = async (): Promise<void> => {
    this.skipped++
  }
  addEventListener = (
    type: string,
    listener: (event: unknown) => void,
  ): void => {
    this.listeners.set(type, listener)
  }

  constructor() {
    serve(this)
  }

  /** Sends an event and waits for what it asked the browser to wait for. */
  async dispatch(type: string, event: object = {}): Promise<void> {
    const waits: Array<Promise<unknown>> = []
    this.listeners.get(type)!({
      ...event,
      waitUntil: (work: Promise<unknown>) => waits.push(work),
    })
    assert.equal(waits.length, 1, `${type} waits`)
    await Promise.all(waits)
  }
  push = async (text?: string): Promise<void> =>
    await this.dispatch('push', {
      data: text == null ? null : { text: () => text },
    })
  /** A press on the last pop-up shown; whether it closed. */
  async click(data: unknown = this.shown.at(-1)?.options.data): Promise<void> {
    let closed = 0
    await this.dispatch('notificationclick', {
      notification: { data, close: () => closed++ },
    })
    assert.equal(closed, 1, 'the pop-up closed')
  }
}

const message = JSON.stringify({
  title: 'Mason cloud budget',
  body: '$85.00 of the $100 budget, past 80%',
  path: BUDGET_PATH,
  tag: 'cloudBudget',
})

describe('U18 the pop-ups’ service worker', () => {
  it('shows what the master sent, in place of the notice’s last pop-up and alerting again', async () => {
    const scope = new FakeScope()
    await scope.push(message)
    assert.deepEqual(scope.shown, [
      {
        title: 'Mason cloud budget',
        options: {
          body: '$85.00 of the $100 budget, past 80%',
          tag: 'cloudBudget',
          renotify: true,
          icon: '/assets/logo/mason-logo-256.png',
          data: { path: BUDGET_PATH },
        },
      },
    ])
  })

  it('always shows something: a message it cannot read, and none, open home', async () => {
    for (const text of ['not JSON', '{"title":"Only"}', undefined]) {
      const scope = new FakeScope()
      await scope.push(text)
      assert.equal(scope.shown.length, 1)
      assert.equal(scope.shown[0]!.title, 'Mason has a notice for you')
      // `renotify` without a tag is refused by the browser.
      assert.equal(scope.shown[0]!.options.tag, 'mason')
      await scope.click()
      assert.deepEqual(scope.opened, [`${ORIGIN}/`])
    }
  })

  it('opens the page on a click: the tab already there, else a new one, and never moves another', async () => {
    const scope = new FakeScope()
    await scope.push(message)
    scope.tabs = [`${ORIGIN}/projects`, `${ORIGIN}${BUDGET_PATH}?tab=pools`]
    await scope.click()
    assert.deepEqual(scope.focused, [`${ORIGIN}${BUDGET_PATH}?tab=pools`])
    assert.deepEqual(scope.opened, [])
    assert.deepEqual(scope.matched, {
      type: 'window',
      includeUncontrolled: true,
    })
    for (const tabs of [[`${ORIGIN}/projects`], []]) {
      scope.opened.length = 0
      scope.focused.length = 0
      scope.tabs = tabs
      await scope.click()
      assert.deepEqual(scope.opened, [ORIGIN + BUDGET_PATH])
      assert.deepEqual(scope.focused, [])
    }
  })

  it('opens home for a path to another origin, one that is no address, and no data', async () => {
    const scope = new FakeScope()
    for (const path of ['https://evil.example/x', '//evil.example', 'http://['])
      await scope.click({ path })
    await scope.click(null)
    assert.deepEqual(scope.opened, Array(4).fill(`${ORIGIN}/`))
  })

  it('takes over at once, and listens for no fetch', async () => {
    const scope = new FakeScope()
    await scope.dispatch('install')
    assert.equal(scope.skipped, 1)
    assert.deepEqual(
      [...scope.listeners.keys()],
      ['install', 'push', 'notificationclick'],
    )
  })
})
