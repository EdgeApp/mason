// This browser's pop-ups: its subscription at its maker's push service, and
// the same on the master. `mason-push` in localStorage says whose pop-ups are
// on here and which master key they were subscribed with. A subscription
// belongs to one key, so `current` ends one made with another before anybody
// uses it. The page renews a browser that is on once per load (`renew`), and
// signs out through `leave`, which ends its pop-ups first.
import { asJSON, asMaybe, asNull, asNumber, asObject, asString } from 'cleaners'
import {
  asPushKey,
  PUSH_PATH,
  PUSH_SUBSCRIPTION_PATH,
  PUSH_WORKER_PATH,
} from '../../shared/api/push.js'
import type { Permission } from '../../shared/permissions.js'
import { ApiError, type ApiClient } from '../api/client.js'

/** Where this browser keeps whose pop-ups are on, and with which key. */
export const PUSH_STORE = 'mason-push'
/** The right the pop-ups need, as the budget they are about does. */
export const PUSH_PERMISSION: Permission = 'settings.read'
/** How long `subscribe()` has once the person has allowed pop-ups. */
export const SUBSCRIBE_MS = 30_000
/** How long signing out waits for the browser to end its subscription. */
export const LEAVE_MS = 2_000

const SILENT =
  'This browser’s push service did not answer. Check that this network lets the browser reach it, then try again.'

/** The worker's certificate is one this browser does not trust. */
export class CertificateError extends Error {}

/** What turning pop-ups on needs, had before the person presses anything. */
export interface PushReady {
  registration: ServiceWorkerRegistration
  /** The master's key, base64url. */
  publicKey: string
}

/** Who is signed in, as the session says. */
export interface PushViewer {
  accountId: number
  permissions: readonly string[]
}

const asStored = asMaybe(
  asJSON(asObject({ accountId: asNumber, publicKey: asString })),
)
const stored = (): ReturnType<typeof asStored> =>
  asStored(localStorage.getItem(PUSH_STORE))
const store = (accountId: number, publicKey: string): void =>
  localStorage.setItem(PUSH_STORE, JSON.stringify({ accountId, publicKey }))
const forget = (): void => localStorage.removeItem(PUSH_STORE)

/** Whether this browser offers push here; it does so only on a secure origin. */
export const pushSupported = (): boolean =>
  'serviceWorker' in navigator &&
  'PushManager' in window &&
  'Notification' in window

/** Rejects with `message` when `work` has not settled in `ms`. */
async function within<T>(
  work: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Waits for the registration's worker to be active, which `subscribe()` needs. */
async function activated(
  registration: ServiceWorkerRegistration,
): Promise<void> {
  if (registration.active != null) return
  const worker = registration.installing ?? registration.waiting
  if (worker == null) throw new Error('The browser dropped the pop-ups’ worker')
  await new Promise<void>((resolve, reject) => {
    const look = (): void => {
      if (worker.state === 'activated') resolve()
      else if (worker.state === 'redundant')
        reject(new Error('The browser could not start the pop-ups’ worker'))
      else return
      worker.removeEventListener('statechange', look)
    }
    worker.addEventListener('statechange', look)
    look()
  })
}

async function register(): Promise<ServiceWorkerRegistration> {
  let registration: ServiceWorkerRegistration
  try {
    registration = await navigator.serviceWorker.register(PUSH_WORKER_PATH, {
      updateViaCache: 'none',
    })
  } catch (error) {
    // What Chrome gives for a certificate it does not trust, even past its warning.
    if ((error as Error).name === 'SecurityError') throw new CertificateError()
    throw error
  }
  await activated(registration)
  return registration
}

async function prepare(client: ApiClient): Promise<PushReady> {
  const [registration, key] = await Promise.allSettled([
    register(),
    client.get(PUSH_PATH, asPushKey),
  ])
  if (registration.status === 'rejected') throw registration.reason
  if (key.status === 'rejected') throw key.reason
  return { registration: registration.value, publicKey: key.value.publicKey }
}

/** What is being had now, for whoever asks meanwhile. */
const preparing = new WeakMap<ApiClient, Promise<PushReady>>()

/**
 * Reads the master's key and registers the worker, once for all who ask
 * while it is under way (a load's renewal and the card). It asks the person
 * nothing.
 */
export function preparePush(client: ApiClient): Promise<PushReady> {
  let ready = preparing.get(client)
  if (ready == null) {
    ready = prepare(client).finally(() => preparing.delete(client))
    preparing.set(client, ready)
  }
  return ready
}

const base64url = (bytes: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')

/**
 * The browser's subscription for the master's key. One made with another key
 * is ended: the push service refuses what this key signs for it, and
 * `subscribe()` fails while it exists. A browser that does not tell a
 * subscription's key is judged by the one saved beside the account.
 */
export async function current({
  registration,
  publicKey,
}: PushReady): Promise<PushSubscription | undefined> {
  const subscription = await registration.pushManager.getSubscription()
  if (subscription == null) return undefined
  const key = subscription.options?.applicationServerKey
  const made = key == null ? stored()?.publicKey : base64url(key)
  if (made === publicKey) return subscription
  await subscription.unsubscribe()
  return undefined
}

/** What signing out ends in each page: its turn-ons and renewals under way. */
const pages = new WeakMap<ApiClient, AbortController>()
const pageOf = (client: ApiClient): AbortController => {
  let page = pages.get(client)
  if (page == null) pages.set(client, (page = new AbortController()))
  return page
}

/** How many turn-ons and renewals are under way in this page. */
let wanting = 0

/** The subscription a turn-on or a renewal in this page made and told the master of. */
let kept: string | undefined

/** The pages whose last turn-on or renewal failed. */
const failed = new WeakSet<ApiClient>()

/**
 * Runs a turn-on or a renewal, which a late subscription may be left to. It
 * fails as signing out begins: what is left of `work` looks at the signal
 * before it subscribes or stores anything.
 */
async function wanted<T>(
  client: ApiClient,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const { signal } = pageOf(client)
  let stop: () => void = () => undefined
  wanting++
  failed.delete(client)
  try {
    signal.throwIfAborted()
    return await Promise.race([
      work(signal),
      new Promise<never>((_resolve, reject) => {
        stop = (): void => reject(signal.reason as Error)
        signal.addEventListener('abort', stop)
      }),
    ])
  } catch (error) {
    failed.add(client)
    throw error
  } finally {
    signal.removeEventListener('abort', stop)
    wanting--
  }
}

/**
 * Subscribes at the browser maker's push service, which a network may keep
 * from ever answering. One that arrives after the wait, or once signing out
 * has begun, is ended, unless another press is waiting for it or has turned
 * pop-ups on with it.
 */
async function subscribe(
  { registration, publicKey }: PushReady,
  signal: AbortSignal,
): Promise<PushSubscription> {
  signal.throwIfAborted()
  const asked = registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: publicKey,
  })
  let late = false
  asked.then(
    (subscription) => {
      if (
        (late || signal.aborted) &&
        wanting === 0 &&
        subscription.endpoint !== kept
      )
        subscription.unsubscribe().catch(() => undefined)
    },
    () => undefined,
  )
  try {
    const subscription = await within(asked, SUBSCRIBE_MS, SILENT)
    signal.throwIfAborted()
    return subscription
  } catch (error) {
    late = true
    throw error
  }
}

/** The endpoint the master last refused, which this browser cannot be on with. */
let refused: string | undefined

const send = async (
  client: ApiClient,
  subscription: PushSubscription,
): Promise<void> => {
  const { endpoint, keys } = subscription.toJSON()
  try {
    await client.put(PUSH_SUBSCRIPTION_PATH, asNull, {
      body: { endpoint, keys },
    })
  } catch (error) {
    // A master out of reach, or in trouble, has refused nothing.
    if (error instanceof ApiError && error.status >= 400 && error.status < 500)
      refused = endpoint
    throw error
  }
  refused = undefined
}

/** Ends whatever subscription the browser has now. */
async function drop({ registration }: PushReady): Promise<void> {
  const subscription = await registration.pushManager.getSubscription()
  await subscription?.unsubscribe()
}

/**
 * Tells the master of a subscription, and answers the one it took. The push
 * service may have dropped this one, which the master then answers 410 for:
 * the browser makes another, once. When that fails too, or gives the same
 * endpoint, nothing is left subscribed. Once signing out has begun it ends
 * nothing itself: `leave` does, and a later press may have subscribed since.
 */
async function tell(
  client: ApiClient,
  ready: PushReady,
  subscription: PushSubscription,
  signal: AbortSignal,
): Promise<PushSubscription> {
  try {
    await send(client, subscription)
    signal.throwIfAborted()
    return subscription
  } catch (error) {
    signal.throwIfAborted()
    if (!(error instanceof ApiError && error.status === 410)) throw error
    try {
      await subscription.unsubscribe()
      const fresh = await subscribe(ready, signal)
      if (fresh.endpoint === subscription.endpoint) throw error
      await send(client, fresh)
      signal.throwIfAborted()
      return fresh
    } catch (failure) {
      signal.throwIfAborted()
      await drop(ready).catch(() => undefined)
      throw failure
    }
  }
}

/**
 * Tells the master of a subscription and remembers it. A renewal that another
 * tab's Turn off or sign-out overtook remembers nothing, and ends what it told
 * the master of.
 */
async function keep(
  client: ApiClient,
  ready: PushReady,
  subscription: PushSubscription,
  accountId: number,
  signal: AbortSignal,
  renewing: boolean,
): Promise<void> {
  const { endpoint } = await tell(client, ready, subscription, signal)
  const now = stored()
  if (renewing && now?.accountId !== accountId) {
    if (now == null) await drop(ready).catch(() => undefined)
    await client
      .delete(PUSH_SUBSCRIPTION_PATH, asNull, { body: { endpoint } })
      .catch(() => undefined)
    throw new Error('Pop-ups were turned off meanwhile')
  }
  kept = endpoint
  store(accountId, ready.publicKey)
}

/**
 * Subscribes this browser for the account and tells the master; when that
 * fails, nothing is left subscribed. `renewing`: without a press, for a
 * browser that is on.
 */
async function subscribeFor(
  client: ApiClient,
  ready: PushReady,
  accountId: number,
  signal: AbortSignal,
  renewing: boolean,
): Promise<void> {
  const subscription =
    (await current(ready)) ?? (await subscribe(ready, signal))
  try {
    await keep(client, ready, subscription, accountId, signal, renewing)
  } catch (error) {
    signal.throwIfAborted()
    // Somebody else's by now, in another tab: theirs to end.
    if (!renewing || (stored()?.accountId ?? accountId) === accountId)
      await drop(ready).catch(() => undefined)
    throw error
  }
}

/** Ends this browser's subscription, without telling the master. */
async function endHere(): Promise<void> {
  const registration =
    await navigator.serviceWorker.getRegistration(PUSH_WORKER_PATH)
  const subscription = await registration?.pushManager.getSubscription()
  await subscription?.unsubscribe()
}

/**
 * Whether this browser's pop-ups are on for the account. One that was on and
 * lost its subscription, has one for an older key, or one the master refused,
 * is subscribed again; if that fails, here or in the load's renewal, nothing
 * is left subscribed and it is off until a press or the next load. A renewal
 * that failed with no subscription left is not tried again here, so nothing
 * is waited for twice. After a renewal that did not reach the master, the
 * browser's own word is taken.
 */
export async function isOn(
  client: ApiClient,
  ready: PushReady,
  accountId: number,
): Promise<boolean> {
  if (stored()?.accountId !== accountId) return false
  if (Notification.permission !== 'granted') {
    forget()
    await endHere().catch(() => undefined)
    return false
  }
  const subscription = await current(ready)
  if (subscription != null && subscription.endpoint !== refused) return true
  if (subscription == null && failed.has(client)) return false
  // Signed out of meanwhile.
  if (stored()?.accountId !== accountId) return false
  return await wanted(client, async (signal) => {
    await subscribeFor(client, ready, accountId, signal, true)
    return true
  }).catch(() => false)
}

/** Turns pop-ups on, once the person has allowed them. */
export const turnOn = async (
  client: ApiClient,
  ready: PushReady,
  accountId: number,
): Promise<void> =>
  await wanted(
    client,
    async (signal) =>
      await subscribeFor(client, ready, accountId, signal, false),
  )

/**
 * Turns pop-ups off, in the browser and then on the master. Once the browser
 * has ended them they are off, whatever the master answers: no later load
 * turns them on again, and a master that did not hear of it drops the browser
 * at its next message, which the push service refuses.
 */
export async function turnOff(
  client: ApiClient,
  { registration }: PushReady,
): Promise<void> {
  const subscription = await registration.pushManager.getSubscription()
  await subscription?.unsubscribe()
  forget()
  kept = undefined
  if (subscription != null)
    await client
      .delete(PUSH_SUBSCRIPTION_PATH, asNull, {
        body: { endpoint: subscription.endpoint },
      })
      .catch(() => undefined)
}

async function renewOnce(client: ApiClient, viewer: PushViewer): Promise<void> {
  const was = stored()
  if (was == null || !pushSupported()) return
  if (
    was.accountId !== viewer.accountId ||
    !viewer.permissions.includes(PUSH_PERMISSION) ||
    Notification.permission !== 'granted'
  ) {
    forget()
    await endHere()
    return
  }
  const ready = await preparePush(client)
  const subscription = await current(ready)
  // Turned off, or signed out of, meanwhile.
  if (stored()?.accountId !== viewer.accountId) return
  await wanted(client, async (signal) => {
    if (subscription == null)
      return await subscribeFor(client, ready, viewer.accountId, signal, true)
    await keep(client, ready, subscription, viewer.accountId, signal, true)
  })
}

const renewals = new WeakMap<ApiClient, Promise<void>>()

/**
 * Sends the browser's subscription again when it is on for the viewer, once
 * per load of the page: a new session, a restored master or an address the
 * browser changed is so picked up without a press. A browser on for somebody
 * else, or whose viewer may no longer have pop-ups, is ended. It never
 * rejects: what fails is tried again at the next load.
 */
export function renew(client: ApiClient, viewer: PushViewer): Promise<void> {
  let renewal = renewals.get(client)
  if (renewal == null) {
    renewal = renewOnce(client, viewer).catch(() => undefined)
    renewals.set(client, renewal)
  }
  return renewal
}

/**
 * Signs out: this browser's pop-ups end first (the master ends its own row
 * with the session, so a push service out of reach holds nobody up), then
 * the session, then the page leaves for `signedOut`. A turn-on or a renewal
 * still under way then subscribes and stores nothing more. After a sign-out
 * that failed, a press in a page that is still there turns them on again.
 */
export async function leave(
  client: ApiClient,
  signedOut: string,
): Promise<void> {
  pageOf(client).abort(new Error('Signing out turned pop-ups off'))
  kept = undefined
  if ('serviceWorker' in navigator) {
    const end = async (): Promise<void> => {
      forget()
      await endHere()
    }
    await within(end(), LEAVE_MS, SILENT).catch(() => undefined)
  }
  await client.signOut().catch(() => pages.delete(client))
  client.leave(signedOut)
}
