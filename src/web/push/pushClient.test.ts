import assert from 'node:assert/strict'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { permissionsOf } from '../../master/permissions.js'
import type { Role } from '../../shared/permissions.js'
import { ApiClient } from '../api/client.js'
import {
  FakePushBrowser,
  FakePushMaster,
  holdTimers,
  KEY,
  OLD_KEY,
} from '../test/push.js'
import {
  fakeNode,
  nodeInfo,
  renderApp,
  shellReplies,
  until,
} from '../test/render.js'
import {
  isOn,
  LEAVE_MS,
  leave,
  preparePush,
  PUSH_STORE,
  renew,
  SUBSCRIBE_MS,
  turnOff,
  turnOn,
} from './pushClient.js'

const viewer = (
  accountId = 1,
  role: Role = 'admin',
): { accountId: number; permissions: string[] } => ({
  accountId,
  permissions: [...permissionsOf(role)],
})
const saved = (): unknown =>
  JSON.parse(localStorage.getItem(PUSH_STORE) ?? 'null')
const save = (accountId: number, publicKey = KEY): void =>
  localStorage.setItem(PUSH_STORE, JSON.stringify({ accountId, publicKey }))

describe('U17 this browser’s pop-ups', () => {
  let browser: FakePushBrowser
  let master: FakePushMaster
  let node: ReturnType<typeof fakeNode>
  let left: string[]
  /** The page loaded again: a new client. */
  const load = (): ApiClient => {
    left = []
    return new ApiClient({
      signIn: '/sign-in',
      fetch: node.fetch,
      navigate: (url) => left.push(url),
    })
  }
  beforeEach(() => {
    browser = new FakePushBrowser().install()
    master = new FakePushMaster()
    node = fakeNode({
      ...shellReplies('admin', 'master', {
        'DELETE /api/v2/session': () => {
          browser.calls.push('sign out')
          return Response.json(null)
        },
      }),
      ...master.replies,
    })
    localStorage.clear()
  })
  afterEach(() => {
    cleanup()
    browser.restore()
    localStorage.clear()
  })

  /** A browser turned on at an earlier visit, whose address the master has. */
  const wasOn = (accountId = 1, key = KEY): string => {
    browser.permission = 'granted'
    browser.subscription = browser.subscribed(key)
    save(accountId, key)
    master.rows.add(browser.subscription.endpoint)
    return browser.subscription.endpoint
  }

  it('registers the worker and waits until it is active', async () => {
    browser.worker = 'installing'
    const client = load()
    const ready = await preparePush(client)
    assert.equal(ready.publicKey, KEY)
    assert.deepEqual(browser.calls, [
      'register /push/worker.js {"updateViaCache":"none"}',
    ])
    browser.worker = 'redundant'
    await assert.rejects(preparePush(client), /could not start the pop-ups’/)
    browser.registration.installing = null
    browser.registration.active = {}
    await preparePush(client)
  })

  it('turns on, and off in the browser first', async () => {
    const client = load()
    const ready = await preparePush(client)
    await turnOn(client, ready, 1)
    const { endpoint } = browser.subscription!
    assert.deepEqual([...master.rows], [endpoint])
    assert.deepEqual(saved(), { accountId: 1, publicKey: KEY })
    browser.permission = 'granted'
    assert.equal(await isOn(client, ready, 1), true)
    assert.equal(await isOn(client, ready, 2), false)
    await turnOff(client, ready)
    assert.equal(browser.subscription, null)
    assert.equal(master.rows.size, 0)
    assert.equal(saved(), null)
  })

  it('leaves nothing subscribed when the master refuses, on or off', async () => {
    const client = load()
    const ready = await preparePush(client)
    master.fail = 500
    await assert.rejects(turnOn(client, ready, 1), /The master is busy/)
    assert.equal(browser.subscription, null)
    assert.equal(saved(), null)
    await turnOn(client, ready, 1)
    // It is off once the browser has ended it: the master drops the row at
    // its next message.
    master.fail = 500
    await turnOff(client, ready)
    assert.equal(browser.subscription, null)
    assert.equal(saved(), null)
    // One the browser cannot end is still on.
    await turnOn(client, ready, 1)
    browser.unsubscribing = async (): Promise<void> => {
      throw new Error('Not now')
    }
    await assert.rejects(turnOff(client, ready), /Not now/)
    assert.deepEqual(saved(), { accountId: 1, publicKey: KEY })
    browser.unsubscribing = async (): Promise<void> => undefined
  })

  for (const lost of [false, true])
    it(`a Turn off in another tab outlasts a renewal the master has not answered yet${lost ? ', of a browser that lost its subscription' : ''}`, async () => {
      wasOn()
      if (lost) browser.subscription = null
      master.rows.clear()
      const answer = master.hold()
      const slow = load()
      const renewal = renew(slow, viewer())
      await until(() => master.requests.includes('PUT'), 'the PUT')
      const other = load()
      await turnOff(other, await preparePush(other))
      answer()
      await renewal
      assert.deepEqual([browser.subscription, saved()], [null, null])
      assert.equal(master.rows.size, 0)
      browser.calls.length = 0
      const next = load()
      await renew(next, viewer())
      assert.equal(await isOn(next, await preparePush(next), 1), false)
      assert(!browser.calls.includes('subscribe'))
    })

  it('a renewal somebody else overtook in another tab leaves theirs alone', async () => {
    wasOn()
    const answer = master.hold()
    const slow = load()
    const renewal = renew(slow, viewer())
    await until(() => master.requests.includes('PUT'), 'the PUT')
    save(2)
    answer()
    await renewal
    assert.notEqual(browser.subscription, null)
    assert.deepEqual(saved(), { accountId: 2, publicKey: KEY })
  })

  it('stays off at the next load after a Turn off the master did not answer', async () => {
    wasOn()
    const client = load()
    await renew(client, viewer())
    const ready = await preparePush(client)
    assert.equal(await isOn(client, ready, 1), true)
    master.fail = 503
    await turnOff(client, ready)
    assert.deepEqual([browser.subscription, saved()], [null, null])
    browser.calls.length = 0
    master.requests.length = 0
    const next = load()
    await renew(next, viewer())
    assert.equal(await isOn(next, await preparePush(next), 1), false)
    assert.equal(browser.subscription, null)
    assert(!browser.calls.includes('subscribe'))
    assert(!master.requests.includes('PUT'))
  })

  it('reads the key and registers once for all who ask meanwhile, and again after', async () => {
    const client = load()
    const [one, other] = await Promise.all([
      preparePush(client),
      preparePush(client),
    ])
    assert.equal(one, other)
    assert.deepEqual(master.requests, ['GET'])
    assert.equal(browser.calls.length, 1)
    await preparePush(client)
    assert.deepEqual(master.requests, ['GET', 'GET'])
    // One that failed is not kept.
    browser.registerError = new Error('Starting')
    await assert.rejects(preparePush(client), /Starting/)
    browser.registerError = undefined
    await preparePush(client)
  })

  it('waits for a silent push service once a load: the look after the renewal does not wait again, and a press does', async () => {
    const timers = holdTimers(SUBSCRIBE_MS)
    try {
      browser.permission = 'granted'
      save(1)
      browser.service = async (): Promise<void> =>
        await new Promise(() => undefined)
      const client = load()
      const subscribes = (): number =>
        browser.calls.filter((call) => call === 'subscribe').length
      const renewal = renew(client, viewer())
      await until(() => subscribes() === 1, 'subscribing')
      timers.fire()
      await renewal
      const ready = await preparePush(client)
      assert.equal(await isOn(client, ready, 1), false)
      assert.equal(await isOn(client, ready, 1), false)
      assert.equal(subscribes(), 1)
      browser.service = async (): Promise<void> => undefined
      await turnOn(client, ready, 1)
      assert.equal(await isOn(client, ready, 1), true)
    } finally {
      timers.restore()
    }
  })

  it('gives subscribe() 30 seconds, and ends a subscription that arrives later', async () => {
    const timers = holdTimers(SUBSCRIBE_MS)
    try {
      const client = load()
      const ready = await preparePush(client)
      let arrive: () => void = () => undefined
      browser.service = async (): Promise<void> =>
        await new Promise<void>((resolve) => {
          arrive = resolve
        })
      const pressed = assert.rejects(
        turnOn(client, ready, 1),
        /push service did not answer\. Check that this network/,
      )
      await until(() => browser.calls.includes('subscribe'), 'subscribing')
      timers.fire()
      await pressed
      arrive()
      await until(() => browser.calls.includes('unsubscribe'), 'ended')
      assert.equal(browser.subscription, null)
      assert.equal(master.rows.size, 0)
    } finally {
      timers.restore()
    }
  })

  it('leaves a late subscription to the press that waits for it, or was turned on with it', async () => {
    const timers = holdTimers(SUBSCRIBE_MS)
    try {
      const client = load()
      const ready = await preparePush(client)
      const waiting: Array<() => void> = []
      browser.service = async (): Promise<void> =>
        await new Promise<void>((resolve) => waiting.push(resolve))
      const first = assert.rejects(turnOn(client, ready, 1))
      await until(() => waiting.length === 1, 'the first press')
      timers.fire()
      await first
      const second = turnOn(client, ready, 1)
      await until(() => waiting.length === 2, 'the second press')
      waiting[0]!()
      await until(() => browser.subscription != null, 'it arrives')
      waiting[1]!()
      await second
      assert.deepEqual([...master.rows], [browser.subscription!.endpoint])

      // The other way round: the later press is done as the first one arrives.
      await turnOff(client, ready)
      browser.calls.length = 0
      const third = assert.rejects(turnOn(client, ready, 1))
      await until(() => waiting.length === 3, 'the third press')
      timers.fire()
      await third
      const fourth = turnOn(client, ready, 1)
      await until(() => waiting.length === 4, 'the fourth press')
      waiting[3]!()
      await fourth
      waiting[2]!()
      await new Promise((resolve) => setTimeout(resolve, 5))
      assert(!browser.calls.includes('unsubscribe'))
      assert.equal(master.rows.size, 1)
    } finally {
      timers.restore()
    }
  })

  it('renews once per load, for the same person only', async () => {
    const endpoint = wasOn()
    master.rows.clear()
    const client = load()
    await Promise.all([renew(client, viewer()), renew(client, viewer())])
    await renew(client, viewer())
    assert.deepEqual(master.requests, ['GET', 'PUT'])
    assert.deepEqual([...master.rows], [endpoint])
    assert(!browser.calls.includes('ask'))

    // Another person here: it ends before anything is sent.
    master.requests.length = 0
    await renew(load(), viewer(2))
    assert.equal(browser.subscription, null)
    assert.equal(saved(), null)
    assert.deepEqual(master.requests, [])
    // Off: nothing is read or registered.
    browser.calls.length = 0
    await renew(load(), viewer())
    assert.deepEqual([master.requests, browser.calls], [[], []])
  })

  it('ends a browser whose permission was withdrawn, or whose person lost the right', async () => {
    wasOn()
    browser.permission = 'default'
    await renew(load(), viewer())
    assert.deepEqual([browser.subscription, saved()], [null, null])
    wasOn()
    await renew(load(), viewer(1, 'developer'))
    assert.deepEqual([browser.subscription, saved()], [null, null])
    // Withdrawn while the page is open, the card's own look ends it.
    wasOn()
    browser.permission = 'denied'
    const client = load()
    assert.equal(await isOn(client, await preparePush(client), 1), false)
    assert.deepEqual([browser.subscription, saved()], [null, null])
  })

  it('moves a subscription made with another key to the master’s, in renewal and for the card', async () => {
    for (const tellsKey of [true, false]) {
      browser.tellsKey = tellsKey
      for (const by of ['renewal', 'card']) {
        const old = wasOn(1, OLD_KEY)
        browser.calls.length = 0
        const client = load()
        if (by === 'renewal') await renew(client, viewer())
        else {
          const ready = await preparePush(client)
          assert.equal(await isOn(client, ready, 1), true)
        }
        const { endpoint } = browser.subscription!
        assert.notEqual(endpoint, old, `${by}, ${tellsKey}`)
        assert.deepEqual(browser.calls.slice(1), ['unsubscribe', 'subscribe'])
        assert(master.rows.has(endpoint))
        assert.deepEqual(saved(), { accountId: 1, publicKey: KEY })
        // With the same key it is left alone.
        browser.calls.length = 0
        await renew(load(), viewer())
        assert.equal(browser.subscription!.endpoint, endpoint)
        assert.equal(browser.calls.length, 1)
      }
    }
  })

  it('is off when moving to the new key fails, and tries again at the next load', async () => {
    wasOn(1, OLD_KEY)
    browser.service = async (): Promise<void> => {
      throw new Error('No network')
    }
    const client = load()
    await renew(client, viewer())
    assert.equal(await isOn(client, await preparePush(client), 1), false)
    assert.equal(browser.subscription, null)
    browser.service = async (): Promise<void> => undefined
    await renew(load(), viewer())
    assert(browser.subscription != null)
  })

  it('a renewal the master does not answer leaves the browser as it is', async () => {
    const endpoint = wasOn()
    master.fail = 503
    await renew(load(), viewer())
    assert.equal(browser.subscription!.endpoint, endpoint)
    assert.deepEqual(saved(), { accountId: 1, publicKey: KEY })
  })

  it('a renewal replaces an endpoint its push service dropped, once', async () => {
    const dead = wasOn()
    master.rows.clear()
    master.gone.add(dead)
    const client = load()
    await renew(client, viewer())
    const { endpoint } = browser.subscription!
    assert.notEqual(endpoint, dead)
    assert.deepEqual([...master.rows], [endpoint])
    assert.deepEqual(master.requests, ['GET', 'PUT', 'PUT'])
    assert.deepEqual(browser.calls.slice(1), ['unsubscribe', 'subscribe'])
    assert.equal(await isOn(client, await preparePush(client), 1), true)
    // The next load only sends the new one.
    master.requests.length = 0
    await renew(load(), viewer())
    assert.deepEqual(master.requests, ['GET', 'PUT'])
    assert.equal(browser.subscription!.endpoint, endpoint)
  })

  it('is off when the new endpoint is refused as well, or is the same one, and never loops', async () => {
    for (const same of [false, true]) {
      const dead = wasOn()
      master.requests.length = 0
      master.rows.clear()
      browser.calls.length = 0
      master.gone.add(same ? dead : 'all')
      browser.sameEndpoint = same ? dead : undefined
      // How often the master is told, for each time a new one is tried.
      const told = same ? 1 : 2
      const puts = (): number =>
        master.requests.splice(0).filter((method) => method === 'PUT').length
      const client = load()
      await renew(client, viewer())
      assert.equal(browser.subscription, null)
      assert.equal(puts(), told)
      const ready = await preparePush(client)
      assert.equal(await isOn(client, ready, 1), false)
      assert.equal(puts(), 0)
      await assert.rejects(turnOn(client, ready, 1), /Subscribe again/)
      assert.equal(puts(), told)
      assert.equal(browser.subscription, null)
      assert.equal(master.rows.size, 0)
      // The next load tries again, and is on once the browser gets a good one.
      master.gone.clear()
      browser.sameEndpoint = undefined
      await renew(load(), viewer())
      assert.equal(master.rows.size, 1)
    }
  })

  it('a press replaces a dead endpoint too', async () => {
    const client = load()
    const ready = await preparePush(client)
    browser.sameEndpoint = 'https://fcm.googleapis.com/fcm/send/dead'
    master.gone.add(browser.sameEndpoint)
    browser.unsubscribing = async (): Promise<void> => {
      browser.sameEndpoint = undefined
    }
    await turnOn(client, ready, 1)
    assert.deepEqual([...master.rows], [browser.subscription!.endpoint])
    assert.deepEqual(saved(), { accountId: 1, publicKey: KEY })
  })

  it('is not on by the browser’s word when the master refused the renewal', async () => {
    for (const [status, on] of [
      [403, false],
      [410, false],
      [503, true],
    ] as const) {
      const endpoint = wasOn()
      // The browser cannot end it either, so it is still there to be asked.
      browser.unsubscribing = async (): Promise<void> => {
        throw new Error('No')
      }
      master.fail = status
      const client = load()
      await renew(client, viewer())
      assert.equal(browser.subscription!.endpoint, endpoint)
      if (!on) master.fail = status
      assert.equal(
        await isOn(client, await preparePush(client), 1),
        on,
        String(status),
      )
    }
  })

  it('U17 a refused renewal is tried once more, and Off leaves nothing subscribed', async () => {
    for (const status of [400, 403, 429])
      for (const again of [false, true]) {
        const endpoint = wasOn()
        master.requests.length = 0
        browser.calls.length = 0
        master.fail = status
        const client = load()
        await renew(client, viewer())
        const ready = await preparePush(client)
        if (again) master.fail = status
        const what = `${status}${again ? ' twice' : ''}`
        assert.equal(await isOn(client, ready, 1), !again, what)
        assert.equal(
          browser.subscription?.endpoint,
          again ? undefined : endpoint,
          what,
        )
        // Off stays off, with nothing asked again.
        assert.equal(await isOn(client, ready, 1), !again, what)
        assert.deepEqual(
          master.requests.filter((method) => method === 'PUT'),
          ['PUT', 'PUT'],
          what,
        )
        assert(!browser.calls.includes('subscribe'), what)
      }
  })

  /** Time for what was held to run to its end. */
  const settle = async (): Promise<void> =>
    await new Promise((resolve) => setTimeout(resolve, 5))

  it('U17 a sign-out before the master has answered leaves nothing on, in a renewal and in a turn-on', async () => {
    for (const by of ['renewal', 'renewal that subscribes', 'press']) {
      browser.permission = 'granted'
      browser.subscription = null
      localStorage.clear()
      if (by === 'renewal') wasOn()
      else if (by !== 'press') save(1)
      master.requests.length = 0
      const answer = master.hold()
      const client = load()
      const work =
        by === 'press'
          ? assert.rejects(
              turnOn(client, await preparePush(client), 1),
              /Signing out turned pop-ups off/,
            )
          : renew(client, viewer())
      await until(() => master.requests.includes('PUT'), `the PUT, ${by}`)
      await leave(client, '/out')
      answer()
      await work
      await settle()
      assert.deepEqual([browser.subscription, saved()], [null, null], by)
      assert.deepEqual(left, ['/out'])

      browser.calls.length = 0
      const next = load()
      await renew(next, viewer())
      assert.equal(await isOn(next, await preparePush(next), 1), false, by)
      assert(!browser.calls.includes('subscribe'), by)
      assert.equal(browser.subscription, null, by)
    }
  })

  it('U17 ends a subscription that arrives once signing out has begun, and subscribes no more', async () => {
    browser.permission = 'granted'
    const client = load()
    const ready = await preparePush(client)
    let arrive: () => void = () => undefined
    browser.service = async (): Promise<void> =>
      await new Promise<void>((resolve) => {
        arrive = resolve
      })
    const pressed = assert.rejects(turnOn(client, ready, 1), /Signing out/)
    await until(() => browser.calls.includes('subscribe'), 'subscribing')
    await leave(client, '/out')
    await pressed
    assert(!browser.calls.includes('unsubscribe'))
    arrive()
    await until(() => browser.calls.includes('unsubscribe'), 'ended')
    await settle()
    assert.deepEqual([browser.subscription, saved()], [null, null])
    assert(!master.requests.includes('PUT'))
    // A press after it asks the push service for nothing.
    browser.calls.length = 0
    await assert.rejects(turnOn(client, ready, 1), /Signing out/)
    assert(!browser.calls.includes('subscribe'))
  })

  it('U17 after a sign-out that failed they are off, and a press turns them on whatever the renewal it cut short still gets', async () => {
    node.set('DELETE /api/v2/session', {
      status: 503,
      body: { error: 'Starting' },
    })
    for (const late of ['taken', 'dropped']) {
      const old = wasOn()
      master.requests.length = 0
      const answer = master.hold()
      const client = load()
      const renewal = renew(client, viewer())
      await until(() => master.requests.includes('PUT'), 'the renewal')
      await leave(client, '/out')
      await renewal
      const ready = await preparePush(client)
      assert.equal(await isOn(client, ready, 1), false)
      assert.deepEqual([browser.subscription, saved()], [null, null])

      await turnOn(client, ready, 1)
      const { endpoint } = browser.subscription!
      assert.notEqual(endpoint, old)
      if (late === 'dropped') master.gone.add(old)
      answer()
      await settle()
      assert.equal(browser.subscription!.endpoint, endpoint, late)
      assert.deepEqual(saved(), { accountId: 1, publicKey: KEY })
      assert.equal(await isOn(client, ready, 1), true, late)
    }
  })

  it('signs out after ending the pop-ups here, and the next sign-in subscribes nothing', async () => {
    wasOn()
    await leave(load(), '/sign-in?signed_out=1')
    assert.deepEqual(browser.calls, ['unsubscribe', 'sign out'])
    assert.equal(saved(), null)
    assert.deepEqual(left, ['/sign-in?signed_out=1'])
    await renew(load(), viewer())
    assert.deepEqual(browser.calls, ['unsubscribe', 'sign out'])
  })

  it('still signs out when the browser cannot end them, takes over 2 seconds, or has no service workers', async () => {
    wasOn()
    browser.unsubscribing = async (): Promise<void> => {
      throw new Error('No')
    }
    await leave(load(), '/out')
    assert.deepEqual(left, ['/out'])

    const timers = holdTimers(LEAVE_MS)
    try {
      wasOn()
      browser.calls.length = 0
      browser.unsubscribing = async (): Promise<void> =>
        await new Promise(() => undefined)
      const leaving = leave(load(), '/out')
      await until(() => browser.calls.includes('unsubscribe'), 'ending')
      assert.deepEqual(left, [])
      timers.fire()
      await leaving
      assert.deepEqual(left, ['/out'])
      assert(browser.calls.includes('sign out'))
    } finally {
      timers.restore()
    }

    browser.restore()
    browser.calls.length = 0
    await leave(load(), '/out')
    assert.deepEqual(browser.calls, ['sign out'])
    assert.deepEqual(left, ['/out'])
  })

  it('the shell renews on the master as it loads, and never on a host', async () => {
    const endpoint = wasOn()
    master.rows.clear()
    const replies = {
      ...shellReplies('admin', 'master'),
      ...master.replies,
    }
    renderApp({ path: '/projects', replies })
    await until(() => master.rows.has(endpoint), 'the renewal')
    assert.deepEqual(master.requests, ['GET', 'PUT'])
    cleanup()
    master.requests.length = 0
    const host = renderApp({
      path: '/projects',
      node: nodeInfo('host'),
      replies: { ...shellReplies('admin', 'host'), ...master.replies },
    })
    await until(
      () => host.node.requests.includes('GET /api/v2/dashboard'),
      'the page',
    )
    assert.deepEqual(master.requests, [])
  })
})
