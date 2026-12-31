// The signed-in app's frame: skip link, sidebar (wide), rail (medium), top
// bar, the page, the floating tab bar (narrow) and the ⌘K palette. It reads
// the session first (a 401 leaves for sign-in with a full load), then the
// node's status, kept current by /live.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react'
import { Outlet, useLocation, useNavigationType } from 'react-router'
import {
  asStatusInfo,
  STATUS_PATH,
  type SessionInfo,
  type StatusInfo,
} from '../../shared/api/index.js'
import { useApi } from '../api/context.js'
import { ApiError } from '../api/client.js'
import { useResource } from '../hooks/useResource.js'
import { useLiveState, useLiveStatus } from '../live/LiveProvider.js'
import { navFor } from '../profile/navigation.js'
import { useProfile } from '../profile/NodeProfile.js'
import { renew } from '../push/pushClient.js'
import { PAGE_TITLE_ID } from '../ui/PageHeader.js'
import { Skeleton, SkeletonText } from '../ui/Skeleton.js'
import { BareShell } from './BareShell.js'
import { CommandPalette } from './CommandPalette.js'
import { viewKey } from './newView.js'
import { Maintenance, Unreachable } from './NodeStates.js'
import { Rail } from './Rail.js'
import { ShellContext, type PageMeta, type Shell } from './ShellContext.js'
import { Sidebar } from './Sidebar.js'
import { SkipLink } from './SkipLink.js'
import { TabBar } from './TabBar.js'
import { TopBar } from './TopBar.js'

/** How often the shell reads its status while /live is down. */
export const STATUS_POLL_MS = 10_000

/** Whether a key press opens the palette: ⌘K or Ctrl K, nothing else held. */
export const opensPalette = (event: KeyboardEvent): boolean =>
  (event.metaKey || event.ctrlKey) &&
  !event.altKey &&
  !event.shiftKey &&
  !event.isComposing &&
  event.key.toLowerCase() === 'k'

/** What a viewer does to look elsewhere on the page. */
const LOOKING = ['wheel', 'touchstart', 'pointerdown', 'keydown']

/**
 * Brings the element with this id to the top of the window, and keeps it
 * there while the page grows above it, its cards still loading, until the
 * viewer scrolls, by whatever means, presses or types. Answers what ends it
 * sooner.
 */
function holdInView(id: string): () => void {
  const page = document.getElementById('main')
  /** How far the window is scrolled, where that leaves the element, and the page's height. */
  const measure = (): { scroll: number; top: number; height: number } => ({
    scroll: window.scrollY,
    top: document.getElementById(id)?.getBoundingClientRect().top ?? Infinity,
    height: page?.getBoundingClientRect().height ?? 0,
  })
  let left = measure()
  const show = (): void => {
    document
      .getElementById(id)
      ?.scrollIntoView?.({ block: 'start', behavior: 'instant' })
    left = measure()
  }
  show()
  // A scroll is the viewer's when it took the element from where it was left.
  // `show`'s own does not, nor does the browser's as it keeps the page in
  // place while something above grows; and while the page has a new height,
  // `growing` is about to show the element again.
  const onScroll = (): void => {
    const { scroll, top, height } = measure()
    if (
      Math.abs(scroll - left.scroll) > 1 &&
      !(Math.abs(top - left.top) <= 1) &&
      height === left.height
    )
      end()
  }
  const growing =
    typeof ResizeObserver === 'function' ? new ResizeObserver(show) : undefined
  if (page != null) growing?.observe(page)
  const end = (): void => {
    growing?.disconnect()
    for (const event of LOOKING) document.removeEventListener(event, end, true)
    document.removeEventListener('scroll', onScroll, true)
  }
  for (const event of LOOKING)
    document.addEventListener(event, end, { capture: true, passive: true })
  document.addEventListener('scroll', onScroll, {
    capture: true,
    passive: true,
  })
  return end
}

/** The page loading: the shell's shape, not a spinner. */
function ShellLoading(): JSX.Element {
  return (
    <BareShell>
      <div className="m-shell-loading">
        <Skeleton width="40%" height="2.5rem" />
        <SkeletonText lines={3} label="Loading Mason" />
      </div>
    </BareShell>
  )
}

/**
 * The newest status the shell has had: /live's while it is up and, once it
 * has dropped, each answer of the status read as it lands. Neither a drop nor
 * a return steps back to an older one: the last stays until the next comes.
 */
function useNewestStatus(
  live: StatusInfo | undefined,
  read: StatusInfo | undefined,
  polling: boolean,
): StatusInfo | undefined {
  const last = useRef<{
    live: StatusInfo | undefined
    read: StatusInfo | undefined
    newest: StatusInfo | undefined
  }>({ live: undefined, read: undefined, newest: undefined })
  const was = last.current
  const newest =
    live !== was.live
      ? live
      : read !== was.read && (polling || live == null)
        ? read
        : was.newest
  last.current = { live, read, newest }
  return newest
}

/** The signed-in frame around every page. */
export function AppShell(): JSX.Element {
  const client = useApi()
  const [session, setSession] = useState<SessionInfo | undefined>()
  const [failure, setFailure] = useState<ApiError | undefined>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const abort = new AbortController()
    client.session({ signal: abort.signal }).then(
      (info) => {
        setFailure(undefined)
        setSession(info)
      },
      (error: unknown) => {
        if (abort.signal.aborted) return
        setFailure(
          error instanceof ApiError ? error : new ApiError(0, String(error)),
        )
      },
    )
    return (): void => abort.abort()
  }, [client, attempt])
  if (session != null) return <SignedIn session={session} />
  // A 401 has already sent the browser to sign in.
  if (failure != null && failure.status !== 401)
    return (
      <Unreachable
        message={failure.message}
        retry={() => setAttempt((n) => n + 1)}
      />
    )
  return <ShellLoading />
}

/** The frame once the viewer is known. */
function SignedIn({ session }: { session: SessionInfo }): JSX.Element {
  const client = useApi()
  const profile = useProfile()
  // This browser's pop-ups, if they are on, are renewed once per load.
  useEffect(() => {
    if (profile.role === 'master') void renew(client, session)
  }, [client, profile.role, session])
  const read = useResource(STATUS_PATH, asStatusInfo)
  const live = useLiveStatus()
  // While /live is down (a host refuses it while its master is unreachable)
  // its last status goes stale, so the status is read again now and every few
  // seconds until the socket is back.
  const socket = useLiveState()
  const polling = socket === 'reconnecting' || socket === 'closed'
  const { reload } = read
  useEffect(() => {
    if (!polling) return undefined
    reload()
    const timer = setInterval(reload, STATUS_POLL_MS)
    return (): void => clearInterval(timer)
  }, [polling, reload])
  const status = useNewestStatus(live, read.data, polling)
  const nav = useMemo(
    () => navFor(profile.role, session.permissions),
    [profile.role, session.permissions],
  )
  const [palette, setPalette] = useState(false)
  const [meta, setMetaState] = useState<PageMeta>({ title: '' })
  const setMeta = useCallback((next: PageMeta) => setMetaState(next), [])
  const openPalette = useCallback(() => setPalette(true), [])
  const atHash = useRef(false)
  const startsAtHash = useCallback(() => atHash.current, [])
  const shell = useMemo<Shell>(
    () => ({
      session,
      status,
      reloadStatus: read.reload,
      nav,
      openPalette,
      setMeta,
      startsAtHash,
    }),
    [session, status, read.reload, nav, openPalette, setMeta, startsAtHash],
  )

  // ⌘K works from the commit that draws the shell: a passive effect may run
  // a tick later, and a key pressed in between would be lost.
  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!opensPalette(event)) return
      event.preventDefault()
      setPalette(true)
    }
    document.addEventListener('keydown', onKey)
    return (): void => document.removeEventListener('keydown', onKey)
  }, [])

  // On every route change, focus moves to the page's h1, which announces
  // it; a new page starts at its top, or at the element the address's hash
  // names, while Back keeps the browser's place. The page the app opens on
  // starts at that element too, and takes no focus.
  // A change of the query alone (a filter, a platform switch) is the same
  // page: it keeps its place and its focus, unless the query chooses a new
  // view (viewKey: the wizard's steps).
  const location = useLocation()
  const navigation = useNavigationType()
  const view = viewKey(location.pathname, location.search)
  const shown = useRef<string | undefined>(undefined)
  const letGo = useRef<(() => void) | undefined>(undefined)
  const { hash } = location
  // Known as the page first draws, before the effect below.
  atHash.current = navigation === 'PUSH' || shown.current == null
  useEffect(() => {
    if (shown.current === view) return
    const opening = shown.current == null
    shown.current = view
    letGo.current?.()
    letGo.current = undefined
    if (navigation === 'PUSH' && !opening) window.scrollTo?.(0, 0)
    if (atHash.current && hash.length > 1)
      letGo.current = holdInView(hash.slice(1))
    if (opening) return
    document.getElementById(PAGE_TITLE_ID)?.focus({ preventScroll: true })
  }, [view, navigation, hash])
  useEffect(() => (): void => letGo.current?.(), [])

  if (status?.link?.maintenance === true) return <Maintenance />
  return (
    <ShellContext.Provider value={shell}>
      <SkipLink />
      <div className="m-app">
        <Sidebar nav={nav} />
        <Rail nav={nav} />
        <TopBar meta={meta} />
        <main className="m-app__main" id="main" tabIndex={-1}>
          <Outlet />
        </main>
        <TabBar nav={nav} onSearch={openPalette} />
      </div>
      <CommandPalette open={palette} onClose={() => setPalette(false)} />
    </ShellContext.Provider>
  )
}
