// Loaded with `mocha --require ./lib/web/test/setup.js` (the source file
// under tsx) by the web tests' own mocha process only, before any spec imports React: installs a jsdom
// window's `window`, `document`, `navigator`, `localStorage` and the rest on
// globalThis. The server suites run in a separate process and never see it.
import { JSDOM } from 'jsdom'

/** The page every web test renders into, at the master's origin. */
export const dom = new JSDOM(
  '<!doctype html><html><head></head><body></body></html>',
  {
    url: 'https://mason.test/',
    pretendToBeVisual: true,
  },
)

const window = dom.window as unknown as Window & typeof globalThis

/**
 * jsdom has no media queries; this answers every query unmatched, and a test
 * replaces `window.matchMedia` to match one.
 */
window.matchMedia = (query: string): MediaQueryList =>
  ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }) as MediaQueryList

/**
 * jsdom has no modal dialogs: showModal() and close() here only open and
 * close it (and close() fires `close`), which is what the app's overlays
 * rely on; the inert page behind is the browser's, proven end to end.
 */
const dialog = window.HTMLDialogElement.prototype as HTMLDialogElement & {
  showModal?: () => void
}
if (typeof dialog.showModal !== 'function') {
  dialog.showModal = function (this: HTMLDialogElement): void {
    this.setAttribute('open', '')
  }
  dialog.close = function (this: HTMLDialogElement): void {
    if (!this.hasAttribute('open')) return
    this.removeAttribute('open')
    this.dispatchEvent(new window.Event('close'))
  }
}

/**
 * jsdom has no AnimationEvent, so React would listen for the prefixed
 * `webkitAnimationEnd` the browsers no longer send; with one defined before
 * React loads it listens for `animationend`, as in the browser.
 */
if (!('AnimationEvent' in dom.window)) {
  class AnimationEvent extends dom.window.Event {
    readonly animationName: string
    readonly elapsedTime: number
    readonly pseudoElement: string
    constructor(type: string, init: AnimationEventInit = {}) {
      super(type, init)
      this.animationName = init.animationName ?? ''
      this.elapsedTime = init.elapsedTime ?? 0
      this.pseudoElement = init.pseudoElement ?? ''
    }
  }
  Object.assign(window, { AnimationEvent })
}

/** Every `showPopover()` and `hidePopover()` call, in order; a test empties it. */
export const popoverCalls: Array<['show' | 'hide', HTMLElement]> = []

/**
 * jsdom has no popovers: showPopover() and hidePopover() record the call and
 * set or clear `data-test-popover-open`, which assertions read. On a
 * <dialog> that is not inert, showPopover() also blurs the focused element,
 * standing in for Chrome's dialog focusing steps, which focus such a
 * <dialog>; on an inert <dialog>, or any other element, it moves no focus.
 */
const popover = window.HTMLElement.prototype as HTMLElement & {
  showPopover?: () => void
}
if (typeof popover.showPopover !== 'function') {
  popover.showPopover = function (this: HTMLElement): void {
    popoverCalls.push(['show', this])
    this.setAttribute('data-test-popover-open', '')
    if (this instanceof window.HTMLDialogElement && !this.hasAttribute('inert'))
      (window.document.activeElement as HTMLElement | null)?.blur()
  }
  popover.hidePopover = function (this: HTMLElement): void {
    popoverCalls.push(['hide', this])
    this.removeAttribute('data-test-popover-open')
  }
}

/** A ResizeObserver a test drives: it calls back only on `trigger`. */
export class FakeResizeObserver {
  readonly targets = new Set<Element>()
  disconnects = 0
  constructor(readonly callback: ResizeObserverCallback) {
    resizeObservers.add(this)
  }
  observe(target: Element): void {
    this.targets.add(target)
  }
  unobserve(target: Element): void {
    this.targets.delete(target)
  }
  disconnect(): void {
    this.disconnects += 1
    this.targets.clear()
    resizeObservers.delete(this)
  }
  /** Reports `target` at `height` (and `width`) px to this observer, if it watches it. */
  trigger(target: Element, height = 0, width = 0): void {
    this.report([{ target, height, width }])
  }
  /** Reports those of these it watches in one call, as a browser does a frame's. */
  report(
    sizes: ReadonlyArray<{ target: Element; height: number; width?: number }>,
  ): void {
    const entries = sizes
      .filter(({ target }) => this.targets.has(target))
      .map(
        ({ target, height, width = 0 }) =>
          ({
            target,
            contentRect: { height, width, x: 0, y: 0, top: 0, left: 0 },
            borderBoxSize: [{ blockSize: height, inlineSize: width }],
            contentBoxSize: [{ blockSize: height, inlineSize: width }],
            devicePixelContentBoxSize: [],
          }) as unknown as ResizeObserverEntry,
      )
    if (entries.length > 0)
      this.callback(entries, this as unknown as ResizeObserver)
  }
}

/** Every live FakeResizeObserver. */
export const resizeObservers = new Set<FakeResizeObserver>()

/** Reports `target` at `height` (and `width`) px to every observer watching it. */
export function triggerResize(
  target: Element,
  height: number,
  width = 0,
): void {
  for (const observer of [...resizeObservers])
    observer.trigger(target, height, width)
}

/** Puts the shared stub back on the window and globalThis. */
export function installResizeObserver(): void {
  Object.assign(window, { ResizeObserver: FakeResizeObserver })
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    writable: true,
    value: FakeResizeObserver,
  })
}
installResizeObserver()

// jsdom does not lay out or scroll; scrolling to the top is a no-op here.
window.scrollTo = (() => undefined) as typeof window.scrollTo

const install = (key: string, get: () => unknown): void => {
  Object.defineProperty(globalThis, key, { configurable: true, get })
}
// What Node already defines (navigator, Event, fetch …) is replaced only
// where the page needs jsdom's own: React builds a FormData of a jsdom form
// when a submit starts a navigation.
for (const key of ['window', 'self', 'document', 'navigator', 'FormData'])
  install(key, () =>
    key === 'window' || key === 'self' ? window : window[key as keyof Window],
  )
for (const key of Object.getOwnPropertyNames(window))
  if (!(key in globalThis)) install(key, () => window[key as keyof Window])
// React's act() warns unless the environment says it is a test.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
