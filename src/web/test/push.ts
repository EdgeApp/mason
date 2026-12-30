// A browser's push under test, which jsdom has none of: the question, the
// worker's registration and the one subscription, recording each call. A test
// installs it, sets how each answers, and puts the page back after.
import {
  PUSH_PATH,
  PUSH_SUBSCRIPTION_PATH,
  type PushSubscriptionRequest,
} from '../../shared/api/push.js'
import type { Reply } from './render.js'

/** Two master keys, as `GET /api/v2/push` answers them. */
export const KEY = Buffer.alloc(65, 4).toString('base64url')
export const OLD_KEY = Buffer.alloc(65, 5).toString('base64url')

export class FakePushBrowser {
  /** What was asked of the browser, in order. */
  readonly calls: string[] = []
  permission: NotificationPermission = 'default'
  /** What the person answers; `default` closes the question. */
  answer: NotificationPermission = 'granted'
  /** Why `register()` fails. */
  registerError: Error | undefined
  /** What the maker's push service does before it answers `subscribe()`. */
  service: () => Promise<void> = async () => undefined
  unsubscribing: () => Promise<void> = async () => undefined
  /** Whether a subscription tells the key it was made with. */
  tellsKey = true
  subscription: PushSubscription | null = null
  /** The address every new subscription gets, in place of one of its own. */
  sameEndpoint: string | undefined
  /** The worker's state as `register()` answers. */
  worker: 'installing' | 'activated' | 'redundant' = 'activated'
  private registered = false
  /** Counts every fake's subscriptions: an address is never given twice. */
  private static made = 0
  private readonly undo: Array<() => void> = []
  private readonly permissionStatus = new window.EventTarget()

  readonly registration = {
    active: null as object | null,
    installing: null as unknown,
    waiting: null,
    pushManager: {
      getSubscription: async (): Promise<PushSubscription | null> =>
        this.subscription,
      subscribe: async (options: {
        applicationServerKey: string
      }): Promise<PushSubscription> => {
        this.calls.push('subscribe')
        await this.service()
        this.subscription ??= this.subscribed(options.applicationServerKey)
        return this.subscription
      },
    },
  }

  /** A subscription made with `key`, as if at an earlier visit. */
  subscribed(key: string): PushSubscription {
    const endpoint =
      this.sameEndpoint ??
      `https://fcm.googleapis.com/fcm/send/${++FakePushBrowser.made}`
    const bytes = Uint8Array.from(Buffer.from(key, 'base64url'))
    this.registered = true
    return {
      endpoint,
      options: this.tellsKey ? { applicationServerKey: bytes.buffer } : {},
      toJSON: () => ({
        endpoint,
        expirationTime: null,
        keys: { p256dh: 'p', auth: 'a' },
      }),
      unsubscribe: async () => {
        this.calls.push('unsubscribe')
        await this.unsubscribing()
        this.subscription = null
        return true
      },
    } as unknown as PushSubscription
  }

  install(): this {
    // Read by the arrow functions of the fake classes below.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const browser = this
    this.define(window.navigator, 'serviceWorker', {
      register: async (path: string, options: object) => {
        this.calls.push(`register ${path} ${JSON.stringify(options)}`)
        if (this.registerError != null) throw this.registerError
        this.registered = true
        const worker = new window.EventTarget() as EventTarget & {
          state: string
        }
        worker.state = this.worker
        this.registration.installing = worker
        if (this.worker === 'installing')
          setTimeout(() => {
            worker.state = 'activated'
            worker.dispatchEvent(new window.Event('statechange'))
          }, 5)
        return this.registration
      },
      getRegistration: async () =>
        this.registered ? this.registration : undefined,
    })
    this.define(window, 'PushManager', class {})
    this.define(
      window,
      'Notification',
      class {
        static get permission(): NotificationPermission {
          return browser.permission
        }
        static requestPermission =
          async (): Promise<NotificationPermission> => {
            browser.calls.push('ask')
            browser.permission = browser.answer
            return browser.answer
          }
      },
    )
    this.define(window.navigator, 'permissions', {
      query: async () => this.permissionStatus,
    })
    return this
  }

  /** The person changes the permission in the browser's settings. */
  change(permission: NotificationPermission, tell = true): void {
    this.permission = permission
    if (tell) this.permissionStatus.dispatchEvent(new window.Event('change'))
  }

  /** Puts a value on the page until `restore()`. */
  define(target: object, key: string, value: unknown): void {
    const was = Object.getOwnPropertyDescriptor(target, key)
    Object.defineProperty(target, key, { configurable: true, value })
    this.undo.push(() => {
      if (was == null) delete (target as Record<string, unknown>)[key]
      else Object.defineProperty(target, key, was)
    })
    if (target === window && !(key in globalThis))
      this.define(globalThis, key, value)
  }

  restore(): void {
    for (const undo of this.undo.splice(0).reverse()) undo()
  }
}

/** The master's push routes: its key, and the endpoints it was told of and has. */
export class FakePushMaster {
  publicKey = KEY
  readonly rows = new Set<string>()
  /** Each request's method, in order. */
  readonly requests: string[] = []
  /** Endpoints whose push service has dropped them; `all` refuses every one. */
  readonly gone = new Set<string>()
  /** Answers the next change with this status in place of taking it. */
  fail: number | undefined
  private held: Promise<void> | undefined

  /** Holds the answer to the next PUT until the function it gives is called. */
  hold(): () => void {
    let answer: () => void = () => undefined
    this.held = new Promise((resolve) => {
      answer = resolve
    })
    return answer
  }

  readonly replies: Record<string, Reply> = {
    [PUSH_PATH]: () => {
      this.requests.push('GET')
      return Response.json({ publicKey: this.publicKey })
    },
    [`PUT ${PUSH_SUBSCRIPTION_PATH}`]: this.changes('PUT', (endpoint) =>
      this.rows.add(endpoint),
    ),
    [`DELETE ${PUSH_SUBSCRIPTION_PATH}`]: this.changes('DELETE', (endpoint) =>
      this.rows.delete(endpoint),
    ),
  }

  private changes(method: string, take: (endpoint: string) => unknown): Reply {
    return (_url: string, init: RequestInit) => {
      this.requests.push(method)
      const answer = (): Response => {
        const status = this.fail
        this.fail = undefined
        if (status != null)
          return Response.json({ error: 'The master is busy' }, { status })
        const { endpoint } = JSON.parse(
          String(init.body),
        ) as PushSubscriptionRequest
        if (
          method === 'PUT' &&
          (this.gone.has(endpoint) || this.gone.has('all'))
        )
          return Response.json({ error: 'Subscribe again' }, { status: 410 })
        take(endpoint)
        return Response.json(null)
      }
      const { held } = this
      if (method !== 'PUT' || held == null) return answer()
      this.held = undefined
      return held.then(answer)
    }
  }
}

/**
 * Holds every `setTimeout` of exactly `ms`, which `fire()` then runs, so a
 * test need not wait half a minute; others run as they are.
 */
export function holdTimers(ms: number): {
  fire: () => void
  restore: () => void
} {
  const original = globalThis.setTimeout
  const held = new Set<() => void>()
  globalThis.setTimeout = ((run: () => void, wait?: number, ...rest: []) => {
    if (wait !== ms) return original(run, wait, ...rest)
    held.add(run)
    return original(() => undefined, 0)
  }) as typeof setTimeout
  return {
    fire: (): void => {
      for (const run of held) run()
      held.clear()
    },
    restore: (): void => {
      globalThis.setTimeout = original
    },
  }
}
