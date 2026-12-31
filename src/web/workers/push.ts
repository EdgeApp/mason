// The pop-ups' service worker: bundle-web.mjs builds it into push-worker.js,
// which the master alone serves, at /push/worker.js. It shows what the
// master sends and opens its page on a click. Its scope, /push/, holds no
// page; it handles no fetch and opens no cache or database, so it can serve
// no old page and hold no secret.
import { asMaybe } from 'cleaners'
import { asPushMessage } from '../../shared/api/push.js'

const ICON = '/assets/logo/mason-logo-256.png'

/** What a pop-up keeps for its click. */
interface PopUpData {
  path: string
}

/** A browser tab, as much of one as this uses. */
export interface PushTab {
  url: string
  focus: () => Promise<unknown>
}

interface Waits {
  waitUntil: (work: Promise<unknown>) => void
}
export interface PushEventLike extends Waits {
  data: { text: () => string } | null
}
export interface ClickEventLike extends Waits {
  notification: { data: unknown; close: () => void }
}

/** The service worker's global scope, as much of it as this uses. */
export interface PushScope {
  location: { origin: string }
  registration: {
    showNotification: (title: string, options: object) => Promise<void>
  }
  clients: {
    matchAll: (options: object) => Promise<readonly PushTab[]>
    openWindow: (url: string) => Promise<unknown>
  }
  skipWaiting: () => Promise<void>
  addEventListener: (
    type: 'install' | 'push' | 'notificationclick',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    listener: (event: any) => void,
  ) => void
}

/**
 * Shows the pop-up. Something is always shown, since a browser withdraws the
 * right after a silent push. `renotify` alerts again when a later pop-up of
 * the same notice takes the place of one still there.
 */
export async function show(
  scope: PushScope,
  text: string | undefined,
): Promise<void> {
  const message = asMaybe(asPushMessage)(text) ?? {
    title: 'Mason has a notice for you',
    body: '',
    path: '/',
    tag: 'mason',
  }
  const data: PopUpData = { path: message.path }
  await scope.registration.showNotification(message.title, {
    body: message.body,
    tag: message.tag,
    renotify: true,
    icon: ICON,
    data,
  })
}

/** The page a pop-up opens: one of this master's, else its home. */
function targetOf(origin: string, path: unknown): URL {
  try {
    const url = new URL(String(path), origin)
    if (url.origin === origin) return url
  } catch {
    // Not an address: home.
  }
  return new URL('/', origin)
}

/**
 * Brings the page forward: a tab already there, else a new one. A tab at
 * another page is left as it is, for the person may be using it.
 */
export async function openPage(scope: PushScope, path: unknown): Promise<void> {
  const target = targetOf(scope.location.origin, path)
  const tabs = await scope.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  })
  const there = tabs.find((tab) => {
    const url = new URL(tab.url)
    return url.origin === target.origin && url.pathname === target.pathname
  })
  if (there != null) await there.focus()
  else await scope.clients.openWindow(target.href)
}

export function serve(scope: PushScope): void {
  // A new version takes over at once; it controls no page to upset.
  scope.addEventListener('install', (event: Waits) =>
    event.waitUntil(scope.skipWaiting()),
  )
  scope.addEventListener('push', (event: PushEventLike) =>
    event.waitUntil(show(scope, event.data?.text())),
  )
  scope.addEventListener('notificationclick', (event: ClickEventLike) => {
    event.notification.close()
    const data = event.notification.data as Partial<PopUpData> | null
    event.waitUntil(openPage(scope, data?.path ?? '/'))
  })
}

const scope = globalThis as unknown as PushScope & { importScripts?: unknown }
// Only inside a worker: a test importing this module does nothing.
if (typeof scope.importScripts === 'function') serve(scope)
