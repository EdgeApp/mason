import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { brotliDecompressSync } from 'node:zlib'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import { useState, type JSX } from 'react'
import { MemoryRouter } from 'react-router'
import { Avatar, initial } from './Avatar.js'
import { Badge, Count } from './Badge.js'
import { Banner, Banners, bySeverity, type BannerItem } from './Banner.js'
import { PlatformMark } from './PlatformMark.js'
import { Button, ButtonLink, buttonClass } from './Button.js'
import { Card } from './Card.js'
import { Chip } from './Chip.js'
import { cx } from './cx.js'
import { Disclosure } from './Disclosure.js'
import { resizeObservers, triggerResize } from '../test/setup.js'
import { EmptyState } from './EmptyState.js'
import { FilterButton } from './FilterButton.js'
import {
  durationMs,
  KeyedGroup,
  Resize,
  Reveal,
  RevealRow,
  showsEmpty,
  PICTURE_ROWS,
  SteadyGroup,
  useLeaving,
} from './Grow.js'
import { Icon } from './Icon.js'
import { glyph, icons } from './icons.js'
import { isApple, Kbd, paletteShortcut } from './Kbd.js'
import { PAGE_TITLE_ID, PageHeader } from './PageHeader.js'
import { SearchInput } from './SearchInput.js'
import { Skeleton, SkeletonText } from './Skeleton.js'
import { Spinner } from './Spinner.js'
import { STATUS, statusOf, statusWord, type Tone } from './status.js'
import { StatusPill } from './StatusPill.js'
import {
  TOAST_ACTION_MS,
  TOAST_MS,
  ToastProvider,
  toneOf,
  useToast,
} from './Toast.js'
import { ToggleInput } from './ToggleInput.js'
import { Toggletip, Tooltip } from './Tooltip.js'
import { until } from '../test/render.js'

afterEach(cleanup)

/**
 * The code points a WOFF2 font's own character map gives a glyph: its table
 * directory, the one Brotli stream its tables share, then the `cmap`'s
 * format 4 subtables.
 */
function woff2CodePoints(font: Buffer): Set<number> {
  let at = 48
  const base128 = (): number => {
    let value = 0
    for (;;) {
      const byte = font[at++]!
      value = value * 128 + (byte & 127)
      if ((byte & 128) === 0) return value
    }
  }
  let start = 0
  let cmapAt: number | undefined
  for (let left = font.readUInt16BE(12); left > 0; left--) {
    const flags = font[at++]!
    const tag = flags & 63
    if (tag === 63) at += 4
    const version = flags >> 6
    const length = base128()
    // glyf and loca (tags 10 and 11) are transformed unless the version is 3.
    const transformed = tag === 10 || tag === 11 ? version !== 3 : version !== 0
    const stored = transformed ? base128() : length
    if (tag === 0) cmapAt = start
    start += stored
  }
  assert(cmapAt != null, 'the font has a cmap')
  const cmap = brotliDecompressSync(
    font.subarray(at, at + font.readUInt32BE(20)),
  ).subarray(cmapAt)
  const codes = new Set<number>()
  for (let n = 0; n < cmap.readUInt16BE(2); n++) {
    const table = cmap.readUInt32BE(4 + n * 8 + 4)
    if (cmap.readUInt16BE(table) !== 4) continue
    const twice = cmap.readUInt16BE(table + 6)
    for (let i = 0; i < twice; i += 2) {
      const ends = table + 14 + i
      const starts = ends + 2 + twice
      const delta = cmap.readUInt16BE(starts + twice)
      const offsetAt = starts + 2 * twice
      const offset = cmap.readUInt16BE(offsetAt)
      const first = cmap.readUInt16BE(starts)
      for (let code = first; code <= cmap.readUInt16BE(ends); code++) {
        const glyphId =
          offset === 0
            ? (code + delta) & 0xffff
            : cmap.readUInt16BE(offsetAt + offset + 2 * (code - first))
        if (glyphId !== 0) codes.add(code)
      }
    }
  }
  return codes
}

describe('The icon table', () => {
  it('lists only glyphs the subset font holds', () => {
    const held = woff2CodePoints(
      readFileSync('assets/fonts/material-symbols-outlined-subset.woff2'),
    )
    const missing = Object.entries(icons).filter(([, code]) => !held.has(code))
    assert.deepEqual(missing, [])
  })

  it('names each glyph of the subset font once, in the private use area', () => {
    const codes = Object.values(icons)
    assert.equal(new Set(codes).size, codes.length)
    assert(codes.every((code) => code >= 0xe000 && code <= 0xf8ff))
  })
})

describe('The status table', () => {
  it('gives every state a tone, a glyph from the subset and a word', () => {
    const tones: Tone[] = [
      'success',
      'running',
      'warning',
      'danger',
      'neutral',
      'info',
    ]
    for (const [key, treatment] of Object.entries(STATUS)) {
      assert(tones.includes(treatment.tone), key)
      assert(treatment.icon in icons, key)
      assert(treatment.word.length > 0, key)
    }
    assert.deepEqual(statusOf('awaiting_approval'), {
      tone: 'warning',
      icon: 'pan_tool',
      word: 'Waiting for approval',
    })
    assert.deepEqual(statusOf('timed_out'), {
      tone: 'danger',
      icon: 'hourglass_top',
      word: 'Timed out',
    })
  })

  it('reads a state it does not know as neutral, with its own name as the word', () => {
    assert.deepEqual(statusOf('rolled_back'), {
      tone: 'neutral',
      icon: 'circle',
      word: 'Rolled back',
    })
    assert.deepEqual(statusOf('toString'), {
      tone: 'neutral',
      icon: 'circle',
      word: 'ToString',
    })
    assert.equal(statusWord('  '), '')
  })
})

describe('The design language’s small components', () => {
  it('draws an icon from the subset, decorative unless named', () => {
    assert.equal(glyph('search'), '')
    render(
      <>
        <Icon name="search" />
        <Icon name="warning" size="lg" label="Warning" className="x" />
      </>,
    )
    const hidden = document.querySelector('.m-icon[aria-hidden="true"]')!
    assert.equal(hidden.textContent, '')
    const named = screen.getByRole('img', { name: 'Warning' })
    assert.equal(named.className, 'm-icon m-icon--lg x')
    assert.equal(cx('a', false, null, undefined, '', 'b'), 'a b')
  })

  it('draws a status as its glyph and word, quiet, live, linked or relabelled', () => {
    render(
      <MemoryRouter>
        <StatusPill status="failed" />
        <StatusPill
          status="idle"
          label="2 / 3 workers idle"
          quiet
          to="/nodes"
          name="Workers"
        />
        <StatusPill status="idle" label="Live" live />
      </MemoryRouter>,
    )
    const failed = screen.getByText('Failed')
    assert.equal(failed.className, 'm-status m-status--danger')
    assert.equal(failed.querySelector('.m-icon')!.textContent, glyph('error'))
    const link = screen.getByRole('link', { name: 'Workers' })
    assert.equal(link.getAttribute('href'), '/nodes')
    assert.match(link.className, /m-status--success m-status--quiet/)
    const live = screen.getByText('Live')
    assert(live.querySelector('.m-dot--live') != null)
    assert.equal(live.querySelector('.m-icon'), null)
  })

  it('draws chips, badges, counts, keys, avatars, spinners and skeletons', () => {
    render(
      <>
        <Chip>Admin</Chip>
        <Chip kind="platform" series={4} icon="android" title="Android">
          Android
        </Chip>
        <Badge count={1284} />
        <Badge count={2} tone="danger" label="2 need you" />
        <Count count={1284} />
        <Kbd>⌘K</Kbd>
        <Avatar name=" paul" size="sm" />
        <Spinner />
        <Spinner size="sm" label="Searching" />
        <Skeleton pill width="4rem" />
        <SkeletonText lines={2} />
        <SkeletonText lines={1} label="One" />
      </>,
    )
    assert.equal(screen.getByText('Admin').className, 'm-chip')
    const platform = screen.getByTitle('Android')
    assert.equal(platform.className, 'm-chip m-chip--platform')
    assert.equal(platform.style.getPropertyValue('--c'), 'var(--m-cat-4)')
    const badge = document.querySelector('.m-badge')!
    assert.equal(badge.textContent, '1,284')
    assert.equal(badge.getAttribute('aria-hidden'), 'true')
    assert.equal(
      screen.getByRole('img', { name: '2 need you' }).className,
      'm-badge m-badge--danger',
    )
    assert.equal(document.querySelector('.m-count')!.textContent, '1,284')
    assert.equal(document.querySelector('kbd.m-kbd')!.textContent, '⌘K')
    assert.equal(document.querySelector('.m-avatar--sm')!.textContent, 'P')
    assert.equal(initial(''), '?')
    assert.equal(screen.getAllByRole('status', { name: 'Loading' }).length, 2)
    assert.equal(
      screen.getByRole('status', { name: 'Searching' }).className,
      'm-spinner m-spinner--sm',
    )
    const pill = document.querySelector<HTMLElement>('.m-skel')!
    assert.equal(pill.style.borderRadius, 'var(--m-radius-pill)')
    assert.equal(pill.style.width, '4rem')
    assert.equal(
      screen.getByRole('status', { name: 'One' }).querySelectorAll('.m-skel')
        .length,
      1,
    )
  })

  it('says ⌘K on Apple platforms and Ctrl K elsewhere', () => {
    assert.equal(
      isApple({ platform: 'MacIntel', userAgent: '' } as Navigator),
      true,
    )
    assert.equal(
      isApple({ platform: '', userAgent: 'Mozilla (iPhone)' } as Navigator),
      true,
    )
    assert.equal(
      paletteShortcut({ platform: 'Win32', userAgent: 'Windows' } as Navigator),
      'Ctrl K',
    )
    assert.equal(
      paletteShortcut({ platform: 'MacIntel', userAgent: '' } as Navigator),
      '⌘K',
    )
  })

  it('draws an empty state with a toned glyph, a heading, words and actions', () => {
    render(
      <>
        <EmptyState
          icon="error"
          tone="danger"
          title="Run unavailable"
          titleAs="h1"
          titleId="t"
          actions={<button>Retry</button>}
        >
          There is no such run.
        </EmptyState>
        <EmptyState>Nothing yet.</EmptyState>
      </>,
    )
    const heading = screen.getByRole('heading', {
      level: 1,
      name: 'Run unavailable',
    })
    assert.equal(heading.id, 't')
    assert.equal(heading.tabIndex, -1)
    const glyphBox = document.querySelector<HTMLElement>('.m-empty__glyph')!
    assert.equal(glyphBox.style.color, 'var(--m-danger-solid)')
    screen.getByText('There is no such run.')
    screen.getByRole('button', { name: 'Retry' })
    assert.equal(document.querySelectorAll('.m-empty__glyph').length, 1)
  })

  it('draws a card with a header, a flush body and a footer', () => {
    render(
      <>
        <Card
          title="Queue"
          actions={<span>2</span>}
          footer={<span>More</span>}
          flat
        >
          <p>body</p>
        </Card>
        <Card flush label="Plain" titleAs="h3">
          <ul />
        </Card>
      </>,
    )
    const card = screen
      .getByRole('heading', { name: 'Queue' })
      .closest('section')!
    assert.equal(card.className, 'm-card m-card--flat')
    assert(card.querySelector('.m-card__body p') != null)
    assert(card.querySelector('.m-card__footer') != null)
    const plain = screen.getByRole('region', { name: 'Plain' })
    assert.equal(plain.querySelector('.m-card__body'), null)
    assert.equal(plain.querySelector('.m-card__header'), null)
  })

  it('draws the page header with the one h1 the route change focuses', () => {
    render(
      <PageHeader
        title="Nodes"
        pill={<span>3</span>}
        description="Workers."
        actions={<button>Pair a node</button>}
      />,
    )
    const h1 = screen.getByRole('heading', { level: 1 })
    assert.equal(h1.id, PAGE_TITLE_ID)
    assert.equal(h1.tabIndex, -1)
    screen.getByText('Workers.')
    screen.getByRole('button', { name: 'Pair a node' })
    cleanup()
    render(<PageHeader title="Plain" />)
    assert.equal(document.querySelector('.m-page__desc'), null)
    assert.equal(document.querySelector('.m-page__actions'), null)
  })
})

describe('Buttons', () => {
  it('uses the library button with Mason’s variant classes', () => {
    let pressed = 0
    render(
      <>
        <Button variant="primary" onClick={() => pressed++}>
          Save
        </Button>
        <Button iconOnly icon="close" label="Close" size="sm" />
        <Button busy variant="danger-filled" onClick={() => pressed++}>
          Remove
        </Button>
      </>,
    )
    const save = screen.getByRole('button', { name: 'Save' })
    assert.match(save.className, /\bios27-btn\b/)
    assert.match(save.className, /\bm-btn m-btn--primary\b/)
    assert.equal(save.getAttribute('type'), 'button')
    save.click()
    assert.equal(pressed, 1)
    const close = screen.getByRole('button', { name: 'Close' })
    assert.match(close.className, /m-btn--secondary m-btn--sm m-btn--icon/)
    assert.equal(close.title, 'Close')
    assert.equal(close.textContent, glyph('close'))
    const busy = screen.getByRole('button', { name: 'Remove' })
    assert.equal(busy.getAttribute('aria-busy'), 'true')
    assert.equal(busy.getAttribute('aria-disabled'), 'true')
    assert.match(busy.className, /m-btn--busy/)
    busy.click()
    assert.equal(pressed, 1)
  })

  it('styles a navigation as a button, in the app or with a full load', () => {
    render(
      <MemoryRouter>
        <ButtonLink to="/backups" variant="secondary" size="sm" icon="backup">
          Open Backups
        </ButtonLink>
        <ButtonLink
          to="/sign-in"
          reloadDocument
          iconOnly
          icon="login"
          label="Sign in"
        />
      </MemoryRouter>,
    )
    const link = screen.getByRole('link', { name: 'Open Backups' })
    assert.equal(link.getAttribute('href'), '/backups')
    assert.equal(link.className, 'm-btn m-btn--secondary m-btn--sm')
    const icon = screen.getByRole('link', { name: 'Sign in' })
    assert.equal(icon.title, 'Sign in')
    assert.equal(
      buttonClass({ busy: true, className: 'x' }),
      'm-btn m-btn--secondary m-btn--busy x',
    )
  })
})

describe('Banners', () => {
  const item = (key: string, tone: BannerItem['tone']): BannerItem => ({
    key,
    tone,
    node: <Banner tone={tone} title={key} />,
  })

  it('draws a banner with its glyph, words, meta and actions, compact or announced', () => {
    render(
      <>
        <Banner
          tone="warning"
          title="The master is unreachable"
          meta="Last reached Today 1426 PT"
          actions={<button>Retry</button>}
          announce
        >
          You are seeing the last synced builds.
        </Banner>
        <Banner tone="info" icon="bolt" title="Test endpoints are on" compact />
      </>,
    )
    const banner = screen.getByRole('status')
    assert.equal(banner.className, 'm-banner m-banner--warning')
    assert.equal(banner.querySelector('.m-icon')!.textContent, glyph('warning'))
    screen.getByText('Last reached Today 1426 PT')
    screen.getByText('You are seeing the last synced builds.')
    const compact = screen
      .getByText('Test endpoints are on')
      .closest('.m-banner')!
    assert.equal(compact.className, 'm-banner m-banner--info m-banner--compact')
    assert.equal(compact.getAttribute('role'), null)
    assert.equal(compact.querySelector('.m-icon')!.textContent, glyph('bolt'))
  })

  it('puts the most severe first and keeps equals in order', () => {
    const sorted = bySeverity([
      item('i', 'info'),
      item('w1', 'warning'),
      item('s', 'success'),
      item('d', 'danger'),
      item('w2', 'warning'),
    ])
    assert.deepEqual(
      sorted.map((entry) => entry.key),
      ['d', 'w1', 'w2', 'i', 's'],
    )
  })

  it('stacks two and collapses the rest into “+N more notices”', async () => {
    const { rerender } = render(<Banners items={[]} />)
    assert.equal(document.querySelector('.m-banners'), null)
    rerender(
      <Banners
        items={[
          item('info', 'info'),
          item('warn', 'warning'),
          item('danger', 'danger'),
          item('ok', 'success'),
        ]}
      />,
    )
    const titles = (): string[] =>
      [...document.querySelectorAll('.m-banner__title')].map(
        (node) => node.textContent!,
      )
    await until(() => titles().length === 2, 'the first two')
    assert.deepEqual(titles(), ['danger', 'warn'])
    const more = screen.getByRole('button', { name: '+2 more notices' })
    assert.equal(more.getAttribute('aria-expanded'), 'false')
    await act(async () => more.click())
    assert.deepEqual(titles(), ['danger', 'warn', 'info', 'ok'])
    await act(async () =>
      screen.getByRole('button', { name: 'Show fewer notices' }).click(),
    )
    assert.deepEqual(titles(), ['danger', 'warn'])
    rerender(
      <Banners
        items={[item('a', 'info'), item('b', 'info'), item('c', 'info')]}
      />,
    )
    await screen.findByRole('button', { name: '+1 more notice' })
    rerender(<Banners items={[item('a', 'info'), item('b', 'info')]} />)
    assert.equal(screen.queryByRole('button'), null)
  })

  it('U9 eases the width of the button as its words change, old and new crossing', async () => {
    const three = [item('a', 'info'), item('b', 'info'), item('c', 'info')]
    for (const overlay of [false, true]) {
      const { rerender } = render(<Banners items={three} overlay={overlay} />)
      const words = (): Element =>
        document.querySelector(
          '.m-banners__more > .m-resize--width > .m-arrive:not([data-ghost])',
        )!
      const first = words()
      assert.equal(first.textContent, '+1 more notice')
      await act(async () => screen.getByRole('button').click())
      const expanded = words()
      assert.equal(expanded.textContent, 'Show fewer notices')
      assert(expanded !== first, 'swapped, not rewritten')
      await act(async () => screen.getByRole('button').click())
      const again = words()
      rerender(
        <Banners items={[...three, item('d', 'info')]} overlay={overlay} />,
      )
      assert.equal(words().textContent, '+2 more notices')
      assert(words() !== again)
      cleanup()
    }
  })

  for (const overlay of [false, true])
    it(`U9 each comes, goes and is collapsed in place, ${overlay ? 'over a page’s content' : 'in the page'}`, async () => {
      const { rerender } = render(<Banners items={[]} overlay={overlay} />)
      assert.equal(document.querySelector('.m-banners'), null)
      const open = (): string[] =>
        [
          ...document.querySelectorAll(
            '.m-banners__list > .m-grow[data-open] .m-banner__title',
          ),
        ].map((node) => node.textContent!)
      const three = [item('a', 'info'), item('b', 'warning'), item('c', 'info')]
      rerender(<Banners items={three} overlay={overlay} />)
      await until(() => open().length === 2, 'the first two')
      assert.deepEqual(open(), ['b', 'a'])
      assert.equal(
        document.querySelector('.m-banners--overlay') != null,
        overlay,
      )
      // The third has its place, closed, before it is asked for; the button is no part of the list.
      assert.equal(
        document.querySelectorAll('.m-banners__list > .m-grow').length,
        3,
      )
      assert(
        document.querySelector(
          '.m-banners > .m-grow[data-open] .m-banners__more',
        ) != null,
      )
      await act(async () =>
        screen.getByRole('button', { name: '+1 more notice' }).click(),
      )
      await until(() => open().length === 3, 'all three')
      await act(async () =>
        screen.getByRole('button', { name: 'Show fewer notices' }).click(),
      )
      await until(() => open().length === 2, 'two again')
      rerender(<Banners items={three.slice(0, 2)} overlay={overlay} />)
      await until(() => screen.queryByRole('button') == null, 'none more')
      rerender(<Banners items={[]} overlay={overlay} />)
      await until(() => document.querySelector('.m-banner') == null, 'all gone')
    })

  it('U9 draws those a page opens with at once, and fades in only what comes after', async () => {
    const { rerender } = render(
      <Banners items={[item('a', 'info'), item('b', 'info')]} />,
    )
    /** Each row around the banners and in them: whether it is open, and was from the start. */
    const rows = (): string[] =>
      [...document.querySelectorAll<HTMLElement>('.m-grow')].map(
        ({ dataset }) =>
          `${dataset.open == null ? 'closed' : 'open'}${dataset.still == null ? '' : ' still'}`,
      )
    assert.deepEqual(rows(), ['open still', 'open still', 'open still'])
    rerender(
      <Banners items={['a', 'b', 'c'].map((key) => item(key, 'info'))} />,
    )
    await until(() => screen.queryByRole('button') != null, 'the button')
    await act(async () => screen.getByRole('button').click())
    assert.deepEqual(rows(), [
      'open still',
      'open still',
      'open still',
      'open',
      'open',
    ])
  })
})

describe('Toasts', () => {
  function Trigger({ action }: { action?: () => void }): JSX.Element {
    const show = useToast()
    return (
      <button
        onClick={() =>
          show({
            text: 'Removed Jo Park from Testers',
            ...(action == null
              ? {}
              : { action: { label: 'Undo', run: action } }),
          })
        }
      >
        Show
      </button>
    )
  }
  const wait = async (ms: number): Promise<void> =>
    await act(
      async () => await new Promise((resolve) => setTimeout(resolve, ms)),
    )

  it('announces a toast in the polite region without taking focus, and lets it go after 4 s', async () => {
    const clock = withClock()
    try {
      render(
        <ToastProvider>
          <Trigger />
        </ToastProvider>,
      )
      const region = screen.getByRole('status')
      assert.equal(region.getAttribute('aria-live'), 'polite')
      const show = screen.getByRole('button', { name: 'Show' })
      show.focus()
      await act(async () => show.click())
      assert.match(region.textContent!, /Removed Jo Park from Testers/)
      assert.equal(document.activeElement, show)
      await clock.advance(TOAST_MS - 10)
      assert.match(region.textContent!, /Removed Jo Park/)
      await clock.advance(20)
      assert.equal(region.textContent, '')
    } finally {
      clock.restore()
    }
    await wait(0)
  })

  it('tones a failure danger and a warning warning, and the rest success', async () => {
    assert.equal(toneOf('error'), 'danger')
    assert.equal(toneOf('warning'), 'warning')
    assert.equal(toneOf('block'), 'success')
    assert.equal(toneOf(undefined), 'success')
    function Fail(): JSX.Element {
      const show = useToast()
      return (
        <button onClick={() => show({ text: 'Unreachable', icon: 'error' })}>
          Fail
        </button>
      )
    }
    render(
      <ToastProvider>
        <Fail />
      </ToastProvider>,
    )
    await act(async () => screen.getByRole('button', { name: 'Fail' }).click())
    assert.equal(
      document.querySelector('.m-toast')!.getAttribute('data-tone'),
      'danger',
    )
  })

  it('keeps one with Undo 10 s, pauses it while hovered or focused, and runs the action', async () => {
    const clock = withClock()
    let undone = 0
    try {
      render(
        <ToastProvider>
          <Trigger action={() => undone++} />
        </ToastProvider>,
      )
      await act(async () =>
        screen.getByRole('button', { name: 'Show' }).click(),
      )
      const toast = document.querySelector<HTMLElement>('.m-toast')!
      await clock.advance(TOAST_MS + 100)
      assert(document.querySelector('.m-toast') != null)
      fireEvent.mouseEnter(toast)
      await clock.advance(TOAST_ACTION_MS)
      assert(document.querySelector('.m-toast') != null, 'paused while hovered')
      fireEvent.mouseLeave(toast)
      const undo = screen.getByRole('button', { name: 'Undo' })
      await act(async () => undo.focus())
      await clock.advance(TOAST_ACTION_MS)
      assert(document.querySelector('.m-toast') != null, 'paused while focused')
      fireEvent.focusIn(undo)
      fireEvent.blur(undo, {
        relatedTarget: screen.getByRole('button', { name: 'Dismiss' }),
      })
      await clock.advance(TOAST_ACTION_MS)
      assert(document.querySelector('.m-toast') != null, 'focus stayed inside')
      fireEvent.blur(undo, { relatedTarget: document.body })
      await act(async () => undo.click())
      assert.equal(undone, 1)
      assert.equal(document.querySelector('.m-toast'), null)
      await act(async () =>
        screen.getByRole('button', { name: 'Show' }).click(),
      )
      await act(async () =>
        screen.getByRole('button', { name: 'Dismiss' }).click(),
      )
      assert.equal(document.querySelector('.m-toast'), null)
    } finally {
      clock.restore()
    }
  })

  it('does nothing outside a provider', () => {
    render(<Trigger />)
    screen.getByRole('button', { name: 'Show' }).click()
    assert.equal(document.querySelector('.m-toast'), null)
  })
})

describe('Tooltips and toggletips', () => {
  it('describes its control, hides on Esc and comes back when the pointer leaves', async () => {
    render(
      <Tooltip content="Available when the run has finished">
        <button>Restart</button>
      </Tooltip>,
    )
    const button = screen.getByRole('button', { name: 'Restart' })
    const tip = screen.getByRole('tooltip')
    assert.equal(button.getAttribute('aria-describedby'), tip.id)
    const wrap = tip.parentElement!
    fireEvent.keyDown(button, { key: 'Escape' })
    assert.equal(wrap.getAttribute('data-dismissed'), '')
    fireEvent.keyDown(button, { key: 'a' })
    fireEvent.mouseLeave(wrap)
    assert.equal(wrap.getAttribute('data-dismissed'), null)
    fireEvent.keyDown(button, { key: 'Escape' })
    fireEvent.blur(button)
    assert.equal(wrap.getAttribute('data-dismissed'), null)
  })

  it('shows a toggletip’s detail in a polite region on press, and hides it on a second press, Esc or a press elsewhere', async () => {
    render(
      <>
        <Toggletip label="About build numbers">
          Each app ID’s numbers rise by one per build.
        </Toggletip>
        <p>Elsewhere</p>
      </>,
    )
    const button = screen.getByRole('button', { name: 'About build numbers' })
    const region = screen.getByRole('status')
    assert.equal(region.textContent, '')
    await act(async () => button.click())
    assert.equal(button.getAttribute('aria-expanded'), 'true')
    assert.match(region.textContent!, /rise by one/)
    await act(async () => button.click())
    assert.equal(region.textContent, '')
    await act(async () => button.click())
    fireEvent.keyDown(button, { key: 'Escape' })
    assert.equal(region.textContent, '')
    await act(async () => button.click())
    fireEvent.mouseDown(region)
    assert.match(region.textContent!, /rise by one/)
    fireEvent.mouseDown(screen.getByText('Elsewhere'))
    assert.equal(region.textContent, '')
  })
})

/** A hand-run clock for timers and Date.now. */
function withClock(): {
  advance: (ms: number) => Promise<void>
  restore: () => void
} {
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout
  const realNow = Date.now
  let now = realNow()
  let next = 0
  const timers = new Map<number, { at: number; run: () => void }>()
  globalThis.setTimeout = ((run: () => void, ms = 0) => {
    next += 1
    timers.set(next, { at: now + ms, run })
    return next
  }) as unknown as typeof setTimeout
  globalThis.clearTimeout = ((id: number) => {
    timers.delete(id)
  }) as typeof clearTimeout
  Date.now = (): number => now
  return {
    advance: async (ms): Promise<void> => {
      now += ms
      await act(async () => {
        for (const [id, timer] of [...timers])
          if (timer.at <= now) {
            timers.delete(id)
            timer.run()
          }
      })
    },
    restore: (): void => {
      globalThis.setTimeout = realSet
      globalThis.clearTimeout = realClear
      Date.now = realNow
    },
  }
}

describe('Platforms, stat tiles and filter pills', () => {
  it('U9 keys a live badge’s and count’s number in a width Resize, and draws a plain one as text', () => {
    const draw = (count: number, live: boolean): JSX.Element => (
      <>
        <Badge count={count} live={live} />
        <Count count={count} live={live} />
      </>
    )
    const { rerender } = render(draw(1284, false))
    assert.equal(document.querySelector('.m-resize') == null, true)
    rerender(draw(1284, true))
    for (const kind of ['.m-badge', '.m-count']) {
      const number = (): Element =>
        document.querySelector(
          `${kind} > .m-resize--width > .m-arrive:not([data-ghost])`,
        )!
      const before = number()
      assert.equal(before.textContent, '1,284')
      rerender(draw(1284, true))
      assert.equal(number() === before, true, 'the same number stays')
      rerender(draw(7, true))
      assert.equal(number() === before, false, 'a new one swaps')
      assert.equal(number().textContent, '7')
      rerender(draw(1284, true))
    }
    rerender(<Count count={undefined} live />)
    const unknown = document.querySelector('.m-count .m-arrive')!
    assert.equal(unknown.textContent, '', 'none that is not known')
  })

  it('U9 gives the pressed filter pill to chosenRef, whichever it is', async () => {
    const { FilterPills } = await import('./FilterPills.js')
    const chosen = { current: null as HTMLButtonElement | null }
    const draw = (value: string): JSX.Element => (
      <FilterPills
        label="Platform"
        value={value}
        onChange={() => undefined}
        chosenRef={chosen}
        options={[
          { key: 'all', label: 'All', count: 3 },
          { key: 'ios', label: 'iOS', count: 2 },
        ]}
      />
    )
    const { rerender } = render(draw('all'))
    assert.equal(chosen.current?.textContent, 'All 3')
    rerender(draw('ios'))
    assert.equal(chosen.current?.textContent, 'iOS 2')
  })

  it('gives every platform one name, colour and glyph, and an unknown one its own name', async () => {
    const { platformLook } = await import('./platform.js')
    assert.deepEqual(platformLook('tvos'), {
      name: 'tvOS',
      series: 2,
      icon: 'ios',
    })
    assert.deepEqual(platformLook('linux'), {
      name: 'linux',
      series: 6,
      icon: 'apps',
    })
  })

  it('draws a stat tile’s unit and foot, a meter of non-zero shares, and pills with one pressed', async () => {
    const { StatTile, Meter } = await import('./StatTile.js')
    const { FilterPills } = await import('./FilterPills.js')
    const chosen: string[] = []
    render(
      <>
        <StatTile label="Storage" value="1.2" unit="GB" foot="Builds" />
        <Meter
          parts={[
            { label: 'iOS', value: 2, series: 1 },
            { label: 'tvOS', value: 0, series: 2 },
          ]}
        />
        <FilterPills
          label="Platform"
          value="all"
          onChange={(key) => chosen.push(key)}
          options={[
            { key: 'all', label: 'All', count: 3 },
            { key: 'ios', label: 'iOS', count: 2 },
          ]}
        />
      </>,
    )
    screen.getByText('GB')
    screen.getByText('Builds')
    screen.getByRole('img', { name: 'iOS 2' })
    fireEvent.click(screen.getByRole('button', { name: 'iOS 2' }))
    assert.deepEqual(chosen, ['ios'])
    assert.equal(
      screen
        .getByRole('button', { name: 'All 3' })
        .getAttribute('aria-pressed'),
      'true',
    )
  })

  it('U8 a stat tile’s foot stays until it has closed, and a run chip keeps its link as what it says changes', async () => {
    const { StatTile } = await import('./StatTile.js')
    const { MoreChip, RunChip } = await import('./RunChip.js')
    const { MemoryRouter } = await import('react-router')
    const style = document.createElement('style')
    style.textContent = '.m-grow { transition-duration: 0.2s; }'
    document.head.append(style)
    const draw = (
      foot: string | undefined,
      status: string | undefined,
      to: string | undefined,
      more: number,
    ): JSX.Element => (
      <MemoryRouter>
        <StatTile label="Projects" value="2" foot={foot} />
        <RunChip
          branch="develop"
          number={7}
          {...(status == null ? {} : { status })}
          {...(to == null ? {} : { to })}
        />
        <MoreChip count={more} to="/runs" name={`${more} more`} />
      </MemoryRouter>
    )
    try {
      const { rerender } = render(draw(undefined, 'queued', '/runs/7', 2))
      const foot = (): Element | null => document.querySelector('.m-stat__foot')
      assert.equal(foot(), null)
      rerender(draw('fixture', 'queued', '/runs/7', 2))
      assert.equal(foot()!.textContent, 'fixture')
      const link = screen.getByRole('link', { name: 'develop, Run 7, Queued' })
      const more = screen.getByRole('link', { name: '2 more' })
      rerender(draw(undefined, 'running', '/runs/7', 3))
      assert.equal(foot()!.textContent, 'fixture', 'held while it closes')
      fireEvent.transitionEnd(foot()!.closest('.m-grow')!, {
        propertyName: 'grid-template-rows',
      })
      assert.equal(foot(), null)
      assert(
        screen.getByRole('link', { name: 'develop, Run 7, Running' }) === link,
      )
      assert(screen.getByRole('link', { name: '3 more' }) === more)
      assert.equal(more.textContent, '+3 more')
      // One that loses its run is no link, and swaps whole.
      rerender(draw(undefined, undefined, undefined, 3))
      const plain = screen.getByRole('img', { name: 'develop, Run 7' })
      assert(!link.isConnected && plain.closest('.m-arrive') != null)
    } finally {
      style.remove()
    }
  })

  it('U18 a meter’s label uses the text it is given, and its parts fill the bar though they add up to less than 1', async () => {
    const { Meter } = await import('./StatTile.js')
    render(
      <Meter
        parts={[
          { label: 'Test VMs', value: 0.03, series: 2, text: '$0.03' },
          { label: 'Build pools', value: 0.01, series: 1, text: '$0.01' },
        ]}
      />,
    )
    const meter = screen.getByRole('img', {
      name: 'Test VMs $0.03, Build pools $0.01',
    })
    const parts = [...meter.children] as HTMLElement[]
    assert.equal(parts[0]!.title, 'Test VMs $0.03')
    assert(
      Math.abs(
        parts.reduce((sum, part) => sum + Number(part.style.flexGrow), 0) - 1,
      ) < 1e-9,
    )
  })

  it('U18 a meter’s part grows from nothing, and shrinks to nothing before it goes', async () => {
    const { Meter } = await import('./StatTile.js')
    const builds = { label: 'Build pools', value: 3, series: 1 }
    const tests = { label: 'Test VMs', value: 1, series: 2 }
    const { container, rerender } = render(<Meter track parts={[builds]} />)
    const grows = (): string[] =>
      [...container.querySelectorAll<HTMLElement>('.m-meter > span')].map(
        (part) => `${part.title} ${part.style.flexGrow}`,
      )
    assert.deepEqual(grows(), ['Build pools 3 1'])
    // It mounts at nothing, and has its share from the next frame: only then
    // do the others give way, so the bar is full in both.
    rerender(<Meter track parts={[builds, tests]} />)
    assert.deepEqual(grows(), ['Build pools 3 1', 'Test VMs 1 0'])
    await waitFor(() =>
      assert.deepEqual(grows(), ['Build pools 3 0.75', 'Test VMs 1 0.25']),
    )
    // A stylesheet's transition holds a part that left until it ends.
    const style = document.createElement('style')
    style.textContent = '.m-meter > span { transition-duration: 0.3s; }'
    document.head.append(style)
    rerender(<Meter track parts={[builds]} />)
    assert.deepEqual(grows(), ['Build pools 3 1', 'Test VMs 1 0'])
    screen.getByRole('img', { name: 'Build pools 3' })
    const leaving = container.querySelector('[title="Test VMs 1"]')!
    fireEvent.transitionEnd(leaving, { propertyName: 'margin-left' })
    assert.equal(grows().length, 2)
    fireEvent.transitionEnd(leaving, { propertyName: 'flex-grow' })
    assert.deepEqual(grows(), ['Build pools 3 1'])
    // With no transition it goes at once, and the empty bar stays.
    style.remove()
    rerender(<Meter track parts={[]} />)
    assert.deepEqual(grows(), [])
    assert(container.querySelector('.m-meter[data-empty]') != null)
  })

  it('U18 ShareToggle is a button that says whether it is open', async () => {
    const { ShareToggle } = await import('./ShareToggle.js')
    let toggled = 0
    const draw = (open: boolean): JSX.Element => (
      <ShareToggle
        label="Test VMs"
        series={2}
        amount="$22.65"
        open={open}
        onToggle={() => toggled++}
      />
    )
    const { rerender } = render(draw(false))
    const button = screen.getByRole('button', { name: /^Test VMs\s*\$22\.65/ })
    // A real button: Enter and Space press it.
    assert.equal(button.tagName, 'BUTTON')
    assert.equal(button.getAttribute('type'), 'button')
    assert.equal(button.getAttribute('aria-expanded'), 'false')
    fireEvent.click(button)
    assert.equal(toggled, 1)
    rerender(draw(true))
    assert.equal(button.getAttribute('aria-expanded'), 'true')
  })
})

describe('Reveal', () => {
  /** A Reveal around a row, in a stack, open or not. */
  const draw = (open: boolean, text = 'Enter a branch.'): JSX.Element => (
    <div className="m-stack">
      <p>above</p>
      <Reveal open={open}>
        <p className="row">
          <span className="inner">{text}</span>
        </p>
      </Reveal>
    </div>
  )
  const grow = (): HTMLElement =>
    document.querySelector<HTMLElement>('.m-grow')!
  const pad = (): HTMLElement =>
    document.querySelector<HTMLElement>('.m-grow__pad')!

  it('reads computed durations', () => {
    assert.equal(durationMs(''), 0)
    assert.equal(durationMs(undefined), 0)
    assert.equal(durationMs('0s, 0.22s'), 220)
    assert.equal(durationMs('150ms'), 150)
    assert.equal(durationMs('auto'), 0)
  })

  it('opens with its children and drops them at once on close with no transition', () => {
    const { rerender } = render(draw(false))
    assert.equal(grow().hasAttribute('data-open'), false)
    assert.equal(document.querySelector('.row'), null)
    rerender(draw(true))
    assert.equal(grow().hasAttribute('data-open'), true)
    assert.equal(document.querySelector('.row')?.textContent, 'Enter a branch.')
    rerender(draw(false, 'gone'))
    assert.equal(grow().hasAttribute('data-open'), false)
    assert.equal(document.querySelector('.row'), null)
  })

  it('keeps its last children while it collapses, and settles only on its own grid-template-rows transitionend', () => {
    const { rerender } = render(draw(true))
    grow().style.transitionDuration = '220ms'
    rerender(draw(false, 'the next text'))
    assert.equal(grow().hasAttribute('data-open'), false)
    assert.equal(grow().hasAttribute('data-leaving'), true)
    assert.equal(document.querySelector('.row')?.textContent, 'Enter a branch.')
    fireEvent.transitionEnd(document.querySelector('.inner')!, {
      propertyName: 'grid-template-rows',
    })
    fireEvent.transitionEnd(grow(), { propertyName: 'opacity' })
    assert.notEqual(document.querySelector('.row'), null)
    fireEvent.transitionEnd(grow(), { propertyName: 'grid-template-rows' })
    assert.equal(document.querySelector('.row'), null)
    assert.equal(grow().hasAttribute('data-leaving'), false)
  })

  it('fades out at full height under Reduce Motion and settles on its own pad’s animationend', () => {
    const { rerender } = render(draw(true))
    pad().style.animationDuration = '200ms'
    rerender(draw(false))
    assert.equal(grow().hasAttribute('data-leaving'), true)
    fireEvent.animationEnd(document.querySelector('.inner')!)
    assert.notEqual(document.querySelector('.row'), null)
    // A transitionend is not what it waits for here.
    fireEvent.transitionEnd(grow(), { propertyName: 'grid-template-rows' })
    assert.notEqual(document.querySelector('.row'), null)
    fireEvent.animationEnd(pad())
    assert.equal(document.querySelector('.row'), null)
  })

  it('calls onClosed once each time it settles closed after being open, and never for one that mounts closed', () => {
    let closed = 0
    const onClosed = (): void => {
      closed += 1
    }
    const drawn = (open: boolean): JSX.Element => (
      <div className="m-stack">
        <Reveal open={open} onClosed={onClosed}>
          <p className="row">row</p>
        </Reveal>
      </div>
    )
    // Mounted closed, and closed again: nothing settled.
    const { rerender } = render(drawn(false))
    rerender(drawn(false))
    assert.equal(closed, 0)
    // No duration (no styles): at once.
    rerender(drawn(true))
    rerender(drawn(false))
    assert.equal(closed, 1)
    // Full motion: on its own grid-template-rows transitionend, once.
    rerender(drawn(true))
    grow().style.transitionDuration = '220ms'
    rerender(drawn(false))
    fireEvent.transitionEnd(grow(), { propertyName: 'opacity' })
    assert.equal(closed, 1)
    fireEvent.transitionEnd(grow(), { propertyName: 'grid-template-rows' })
    fireEvent.transitionEnd(grow(), { propertyName: 'grid-template-rows' })
    assert.equal(closed, 2)
    // Reduce Motion: on its pad's animationend, once.
    grow().style.transitionDuration = ''
    rerender(drawn(true))
    pad().style.animationDuration = '200ms'
    rerender(drawn(false))
    fireEvent.transitionEnd(grow(), { propertyName: 'grid-template-rows' })
    assert.equal(closed, 2)
    fireEvent.animationEnd(pad())
    fireEvent.animationEnd(pad())
    assert.equal(closed, 3)
  })

  it('takes a focus ring’s reach only when asked', () => {
    const { rerender } = render(<Reveal open>row</Reveal>)
    assert.equal(grow().className, 'm-grow')
    rerender(
      <Reveal open reach>
        row
      </Reveal>,
    )
    assert.equal(grow().className, 'm-grow m-grow--reach')
  })

  it('U14 leaves a card’s shadow unclipped at rest only when asked, clipping while it moves and while it is closed', () => {
    const css = readFileSync('src/web/theme/components.css', 'utf8')
    const { rerender } = render(<Reveal open>card</Reveal>)
    assert.equal(grow().className, 'm-grow')
    rerender(
      <Reveal open unclipped>
        card
      </Reveal>,
    )
    assert.equal(grow().className, 'm-grow m-grow--unclipped')
    const rule = (selector: string): string =>
      css.split(`\n${selector} { `)[1]?.split(' }')[0] ?? ''
    assert.match(rule('.m-grow__clip'), /overflow: hidden/)
    // Closed or closing it clips at once; open, only once the row has grown.
    assert.match(rule('.m-grow--unclipped > .m-grow__clip'), /overflow-y: clip/)
    assert.match(
      rule('.m-grow--unclipped[data-open] > .m-grow__clip'),
      /overflow-y: visible; transition: overflow-y 0s linear var\(--m-dur-base\) allow-discrete/,
    )
  })

  it('opens again while it collapses, with its new children', () => {
    const { rerender } = render(draw(true))
    grow().style.transitionDuration = '220ms'
    rerender(draw(false))
    rerender(draw(true, 'again'))
    assert.equal(grow().hasAttribute('data-leaving'), false)
    assert.equal(grow().hasAttribute('data-open'), true)
    assert.equal(document.querySelector('.row')?.textContent, 'again')
    // A late transitionend from the collapse does not close it.
    fireEvent.transitionEnd(grow(), { propertyName: 'grid-template-rows' })
    assert.equal(document.querySelector('.row')?.textContent, 'again')
  })
})

describe('RevealRow', () => {
  let closed = 0
  const draw = (open: boolean): JSX.Element => (
    <table>
      <tbody>
        <RevealRow
          data-device="a"
          open={open}
          onClosed={() => {
            closed += 1
          }}
          cells={[
            { content: <strong>name</strong> },
            { className: 'm-num', content: '3' },
          ]}
        />
      </tbody>
    </table>
  )
  const tr = (): HTMLElement => document.querySelector<HTMLElement>('tr')!
  const reveals = (): HTMLElement[] => [
    ...tr().querySelectorAll<HTMLElement>(':scope > td > .m-grow'),
  ]

  it('draws each cell’s content in a Reveal that shows a focus ring, and reports closed once', () => {
    closed = 0
    const { rerender } = render(draw(true))
    assert.equal(tr().dataset.device, 'a')
    assert.equal(tr().hasAttribute('data-open'), true)
    assert.deepEqual(
      [...tr().children].map((td) => [td.className, td.textContent]),
      [
        ['', 'name'],
        ['m-num', '3'],
      ],
    )
    assert.equal(reveals().length, 2)
    for (const reveal of reveals()) {
      assert.equal(reveal.className, 'm-grow m-grow--reach')
      reveal.style.transitionDuration = '220ms'
    }
    assert.equal(tr().hasAttribute('inert'), false)
    rerender(draw(false))
    assert.equal(tr().hasAttribute('data-open'), false)
    assert.equal(tr().textContent, 'name3')
    // What is leaving takes no input, from the first frame it closes.
    assert.equal(tr().hasAttribute('inert'), true)
    for (const reveal of reveals().reverse())
      fireEvent.transitionEnd(reveal, { propertyName: 'grid-template-rows' })
    assert.equal(closed, 1)
    // Settled closed: a row with nothing in it.
    assert.equal(tr().textContent, '')
    assert.equal(tr().querySelector('strong') == null, true)
  })

  it('with `keep`, holds its cells’ content once closed, out of reach, and passes its cells’ attributes on', () => {
    const kept = (open: boolean): JSX.Element => (
      <table>
        <tbody>
          <RevealRow
            className="mine"
            open={open}
            keep
            cells={[{ 'data-label': 'Name', colSpan: 2, content: 'name' }]}
          />
        </tbody>
      </table>
    )
    const { rerender } = render(kept(true))
    assert.equal(tr().className, 'm-growrow mine')
    const cell = tr().querySelector('td')!
    assert.equal(cell.dataset.label, 'Name')
    assert.equal(cell.colSpan, 2)
    const pad = tr().querySelector('.m-grow__pad')!
    assert.equal(pad.hasAttribute('inert'), false)
    assert.equal(pad.hasAttribute('aria-hidden'), false)
    rerender(kept(false))
    assert.equal(tr().textContent, 'name')
    assert.equal(pad.hasAttribute('inert'), true)
    assert.equal(pad.getAttribute('aria-hidden'), 'true')
    rerender(kept(true))
    assert.equal(pad.hasAttribute('inert'), false)
  })

  it('mounts closed without reporting it', () => {
    closed = 0
    render(draw(false))
    assert.equal(closed, 0)
    assert.equal(tr().textContent, '')
  })
})

describe('KeyedGroup', () => {
  const draw = (offered: string[]): JSX.Element => (
    <>
      <button type="button" id="outside">
        outside
      </button>
      <KeyedGroup id={offered.join(' ')} className="m-row">
        {offered.map((name) => (
          <button key={name} type="button" data-action={name}>
            {name}
          </button>
        ))}
      </KeyedGroup>
    </>
  )
  const box = (): HTMLElement =>
    document.querySelector<HTMLElement>('.m-resize')!
  const control = (name: string): HTMLElement =>
    box().querySelector<HTMLElement>(
      `:scope > :not([data-ghost]) [data-action="${name}"]`,
    )!
  const focused = (): string | undefined =>
    (document.activeElement as HTMLElement | null)?.textContent ?? undefined

  it('swaps its one child when what it offers changes, keeps it when not, and is an empty child with nothing', () => {
    const { rerender } = render(draw(['lease', 'commands']))
    const first = box().firstElementChild
    assert.equal(first?.className, 'm-row m-arrive')
    rerender(draw(['lease', 'commands']))
    assert.equal(box().firstElementChild === first, true)
    rerender(draw([]))
    assert.equal(box().children.length, 1)
    assert.equal(box().firstElementChild === first, false)
    assert.equal(box().firstElementChild?.childNodes.length, 0)
    rerender(draw(['lease']))
    assert.equal(box().children.length, 1)
    assert.equal(box().textContent, 'lease')
    cleanup()
    render(<KeyedGroup id="plain">text</KeyedGroup>)
    assert.equal(box().firstElementChild?.className, 'm-arrive')
  })

  it('moves focus from the old group to the control of the same name, else to the first, and leaves focus elsewhere alone', () => {
    const { rerender } = render(draw(['lease', 'commands']))
    control('commands').focus()
    rerender(draw(['view', 'release', 'commands']))
    assert.equal(document.activeElement === control('commands'), true)
    control('release').focus()
    rerender(draw(['lease', 'commands']))
    assert.equal(document.activeElement === control('lease'), true)
    document.getElementById('outside')!.focus()
    rerender(draw(['commands']))
    assert.equal(focused(), 'outside')
    control('commands').focus()
    rerender(draw([]))
    assert.equal(document.activeElement === document.body, true)
    // Nothing is remembered from a group that offered nothing.
    rerender(draw(['lease']))
    assert.equal(document.activeElement === document.body, true)
  })
})

describe('SteadyGroup', () => {
  const draw = (id: string, names: string[]): JSX.Element => (
    <SteadyGroup id={id} className="m-swap">
      {names.map((name) => (
        <input key={name} id={name} name={name} defaultValue="linux" />
      ))}
      <select id="image" defaultValue="b">
        <option>a</option>
        <option>b</option>
      </select>
    </SteadyGroup>
  )
  const box = (): HTMLElement =>
    document.querySelector<HTMLElement>('.m-resize')!
  const field = (name: string): HTMLInputElement =>
    document.getElementById(name) as HTMLInputElement

  it('keeps a field that stays as it changes: its focus, caret and typed text', () => {
    const { rerender } = render(draw('one', ['name', 'type']))
    const type = field('type')
    type.focus()
    fireEvent.change(type, { target: { value: 'half' } })
    type.setSelectionRange(2, 2)
    rerender(draw('two', ['type', 'cpus']))
    assert.equal(field('type') === type, true)
    assert.equal(document.activeElement === type, true)
    assert.deepEqual([type.value, type.selectionStart], ['half', 2])
    assert.equal(field('name') == null, true)
    // With no fade to wait for, no picture of the old group is left.
    assert.equal(box().children.length, 1)
  })

  it('fades a picture of the old group out over the new, held at its size, and fades in again each time', () => {
    const style = document.createElement('style')
    style.textContent =
      '.m-resize > [data-ghost] { animation-duration: 100ms; }'
    document.head.append(style)
    try {
      const { rerender } = render(draw('one', ['name', 'type']))
      const group = box().firstElementChild as HTMLElement
      assert.equal(group.className, 'm-swap m-arrive')
      act(() => triggerResize(group, 80))
      box().style.transitionDuration = '220ms'
      fireEvent.change(field('name'), { target: { value: 'typed' } })
      // Drawn again with the same id, nothing moves.
      rerender(draw('one', ['name', 'type']))
      assert.equal(box().children.length, 1)
      assert.equal(group.dataset.redrawn, undefined)
      rerender(draw('two', ['type']))
      assert.equal(box().firstElementChild === group, true)
      assert.equal(group.dataset.redrawn, '')
      assert.equal(box().style.height, '80px')
      const picture = box().lastElementChild as HTMLElement
      assert.equal(picture.dataset.ghost, '')
      assert.equal(picture.dataset.redrawn, undefined)
      assert.equal(picture.inert, true)
      // As it was drawn, and answering for no field of the group's.
      assert.deepEqual(
        [...picture.querySelectorAll('input')].map((input) => input.value),
        ['typed', 'linux'],
      )
      assert.equal(picture.querySelector('select')!.value, 'b')
      assert.equal(picture.querySelector('[id], [name], [for]') == null, true)
      act(() => triggerResize(group, 120))
      assert.equal(box().style.height, '120px')
      // A change on its way: the picture has no picture in it.
      rerender(draw('three', ['type', 'cpus']))
      assert.equal(group.dataset.redrawn, undefined)
      assert.equal(box().querySelectorAll('[data-ghost]').length, 2)
      assert.equal(
        box().querySelectorAll('[data-ghost] [data-ghost]').length,
        0,
      )
      for (const ghost of box().querySelectorAll('[data-ghost]'))
        fireEvent.animationEnd(ghost)
      assert.equal(box().children.length, 1)
    } finally {
      style.remove()
    }
  })

  it('pictures the first rows of a long table alone, its columns as wide as they were, and the choices in them', () => {
    const style = document.createElement('style')
    style.textContent =
      '.m-resize > [data-ghost] { animation-duration: 100ms; }'
    document.head.append(style)
    const table = (id: string, rows: number): JSX.Element => (
      <SteadyGroup id={id}>
        <table>
          <thead>
            <tr>
              <th>Name</th>
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: rows }, (_, n) => (
              <tr key={n}>
                <td>
                  <select defaultValue={n === 1 ? 'b' : 'a'}>
                    <option>a</option>
                    <option>b</option>
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <select defaultValue="b">
          <option>a</option>
          <option>b</option>
        </select>
      </SteadyGroup>
    )
    try {
      const { rerender } = render(table('one', PICTURE_ROWS + 20))
      act(() => triggerResize(box().firstElementChild!, 80))
      rerender(table('two', PICTURE_ROWS))
      const long = box().querySelector('[data-ghost]')!
      assert.equal(long.querySelectorAll('tbody > tr').length, PICTURE_ROWS)
      assert.equal(long.querySelector('th')!.style.width, '0px')
      const chosen = [...long.querySelectorAll('select')].map(
        (select) => select.value,
      )
      assert.equal(chosen.length, PICTURE_ROWS + 1)
      assert.deepEqual(
        [chosen[0], chosen[1], chosen[2], chosen.at(-1)],
        ['a', 'b', 'a', 'b'],
      )
      fireEvent.animationEnd(long)
      // One that fits is copied whole, as it is.
      rerender(table('three', 1))
      const short = box().querySelector('[data-ghost]')!
      assert.equal(short.querySelectorAll('tbody > tr').length, PICTURE_ROWS)
      assert.equal(short.querySelector('th')!.style.width, '')
    } finally {
      style.remove()
    }
  })

  it('pictures the first items of a long list alone, also of one in a table or in a list', () => {
    const style = document.createElement('style')
    style.textContent =
      '.m-resize > [data-ghost] { animation-duration: 100ms; }'
    document.head.append(style)
    const items = (length: number, last: JSX.Element): JSX.Element[] =>
      Array.from({ length }, (_, n) => (
        <li key={n}>{n === length - 1 ? last : n}</li>
      ))
    const choice = (
      <select defaultValue="b">
        <option>a</option>
        <option>b</option>
      </select>
    )
    const long = PICTURE_ROWS + 20
    const lists = (id: string): JSX.Element => (
      <SteadyGroup id={id}>
        <ol>{items(long, choice)}</ol>
        <ul>{items(PICTURE_ROWS, choice)}</ul>
        <table>
          <tbody>
            <tr>
              <td>
                <ul>
                  {items(
                    long,
                    <table>
                      <tbody>
                        <tr>
                          <th>Not pictured</th>
                        </tr>
                      </tbody>
                    </table>,
                  )}
                </ul>
              </td>
              <th>Pictured</th>
            </tr>
          </tbody>
        </table>
        <ul className="outer">
          <li>
            <ol>{items(long, choice)}</ol>
          </li>
        </ul>
      </SteadyGroup>
    )
    try {
      const { rerender } = render(lists('one'))
      act(() => triggerResize(box().firstElementChild!, 80))
      rerender(lists('two'))
      const picture = box().querySelector('[data-ghost]')!
      assert.deepEqual(
        [...picture.querySelectorAll('ol, ul')].map(
          (list) => list.children.length,
        ),
        [PICTURE_ROWS, PICTURE_ROWS, PICTURE_ROWS, 1, PICTURE_ROWS],
      )
      const first = picture.querySelector('ol')!.children
      assert.deepEqual(
        [first[0]!.textContent, first[PICTURE_ROWS - 1]!.textContent],
        ['0', `${PICTURE_ROWS - 1}`],
      )
      // What is left out takes no other's place: the one choice, and the one head.
      assert.deepEqual(
        [...picture.querySelectorAll('select')].map((select) => select.value),
        ['b'],
      )
      assert.deepEqual(
        [...picture.querySelectorAll('th')].map((head) => [
          head.textContent,
          head.style.width,
        ]),
        [['Pictured', '0px']],
      )
    } finally {
      style.remove()
    }
  })

  it('lets go when the new content is as tall as the old', () => {
    const { rerender } = render(draw('one', ['name']))
    const group = box().firstElementChild!
    act(() => triggerResize(group, 80))
    box().style.transitionDuration = '220ms'
    rerender(draw('two', ['type']))
    assert.equal(box().style.height, '80px')
    act(() => triggerResize(group, 80))
    assert.equal(box().style.height, '')
  })
})

describe('useLeaving', () => {
  interface Item {
    id: string
    text: string
  }
  /** A list whose rows grow in and out, each in its own Reveal. */
  function List({
    items,
    view,
  }: {
    items: Item[]
    view?: number
  }): JSX.Element {
    const rows = useLeaving(items, (item) => item.id, view)
    return (
      <ul>
        {rows.map(({ key, item, present, onClosed }) => (
          <li key={key} data-key={key} data-present={present ? '' : undefined}>
            <Reveal open={present} onClosed={onClosed}>
              <span className="text">{item.text}</span>
            </Reveal>
          </li>
        ))}
      </ul>
    )
  }
  const a = { id: 'a', text: 'A' }
  const b = { id: 'b', text: 'B' }
  const c = { id: 'c', text: 'C' }
  /** Each row drawn: its key, whether present, and its text. */
  const rows = (): string[] =>
    [...document.querySelectorAll<HTMLElement>('li')].map(
      (li) =>
        `${li.dataset.key}${li.dataset.present != null ? '' : ' leaving'}:${li.querySelector('.text')?.textContent ?? ''}`,
    )
  const growOf = (key: string): HTMLElement =>
    document.querySelector<HTMLElement>(`li[data-key=${key}] > .m-grow`)!
  const frame = async (): Promise<void> => {
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve))
    })
  }

  it('forgets a row that came and went before its frame, as on a hidden page', async () => {
    const closers = new Map<string, () => void>()
    function Kept({ items }: { items: Item[] }): JSX.Element {
      for (const { key, onClosed } of useLeaving(items, (item) => item.id))
        closers.set(String(key), onClosed)
      return <></>
    }
    const real = window.requestAnimationFrame
    window.requestAnimationFrame = (): number => 0
    try {
      const { rerender } = render(<Kept items={[a]} />)
      rerender(<Kept items={[a, b]} />)
      const first = new Map(closers)
      rerender(<Kept items={[a]} />)
      rerender(<Kept items={[a, b]} />)
      assert.equal(closers.get('a'), first.get('a'))
      assert.notEqual(closers.get('b'), first.get('b'))
    } finally {
      window.requestAnimationFrame = real
    }
  })

  it('draws the first render’s items present at once, and an arrival closed, then open from the next frame', async () => {
    const { rerender } = render(<List items={[a, c]} />)
    assert.deepEqual(rows(), ['a:A', 'c:C'])
    assert.ok(growOf('a').hasAttribute('data-open'))
    rerender(<List items={[a, b, c]} />)
    // Mounted closed, in its place.
    assert.deepEqual(rows(), ['a:A', 'b leaving:', 'c:C'])
    assert.equal(growOf('b').hasAttribute('data-open'), false)
    await frame()
    assert.deepEqual(rows(), ['a:A', 'b:B', 'c:C'])
    assert.ok(growOf('b').hasAttribute('data-open'))
  })

  it('draws another view whole: nothing kept of what left, what arrives open at once, and rows of one view as ever', async () => {
    const { rerender } = render(<List items={[a, b]} view={0} />)
    for (const key of ['a', 'b']) growOf(key).style.transitionDuration = '220ms'
    // Leaving as the view changes, it goes with it.
    rerender(<List items={[b]} view={0} />)
    assert.deepEqual(rows(), ['a leaving:A', 'b:B'])
    rerender(<List items={[c]} view={1} />)
    assert.deepEqual(rows(), ['c:C'])
    assert.ok(growOf('c').hasAttribute('data-open'))
    rerender(<List items={[a, c]} view={1} />)
    assert.deepEqual(rows(), ['a leaving:', 'c:C'])
    await frame()
    assert.deepEqual(rows(), ['a:A', 'c:C'])
  })

  it('showsEmpty holds an empty state until the first arrival opens, so both move in one frame', async () => {
    const seen: string[] = []
    function Empty({ items }: { items: Item[] }): JSX.Element {
      const list = useLeaving(items, (item) => item.id)
      seen.push(
        `${showsEmpty(list, items.length) ? 'empty' : '-'} ${list.map(({ key, present }) => `${key}${present ? '+' : ''}`).join()}`,
      )
      return (
        <>
          {list.map(({ key, present, onClosed }) => (
            <Reveal key={key} open={present} onClosed={onClosed} />
          ))}
        </>
      )
    }
    const { rerender } = render(<Empty items={[]} />)
    rerender(<Empty items={[a]} />)
    await frame()
    assert.deepEqual(seen, ['empty ', 'empty a', '- a+'])
    // Another arrival beside one that shows brings nothing back.
    rerender(<Empty items={[a, b]} />)
    assert.equal(seen.at(-1), '- a+,b')
    await frame()
    // One replaced by another: the old one still shows.
    document.querySelector<HTMLElement>('.m-grow')!.style.transitionDuration =
      '220ms'
    rerender(<Empty items={[b]} />)
    assert.equal(seen.at(-1), '- a,b+')
    rerender(<Empty items={[]} />)
    assert.equal(seen.at(-1)!.startsWith('empty '), true)
  })

  it('keeps a leaving row, not present, with its last value in its place until its Reveal settles on its grid-template-rows transitionend', () => {
    const { rerender } = render(<List items={[a, b, c]} />)
    growOf('a').style.transitionDuration = '220ms'
    rerender(<List items={[{ ...a, text: 'A last' }, b, c]} />)
    rerender(<List items={[b, c]} />)
    assert.deepEqual(rows(), ['a leaving:A last', 'b:B', 'c:C'])
    assert.ok(growOf('a').hasAttribute('data-leaving'))
    fireEvent.transitionEnd(growOf('a'), { propertyName: 'opacity' })
    fireEvent.transitionEnd(growOf('b'), { propertyName: 'grid-template-rows' })
    assert.deepEqual(rows(), ['a leaving:A last', 'b:B', 'c:C'])
    fireEvent.transitionEnd(growOf('a'), { propertyName: 'grid-template-rows' })
    assert.deepEqual(rows(), ['b:B', 'c:C'])
  })

  it('keeps rows that leave together in their order, the first included, each until its own Reveal settles', () => {
    const d = { id: 'd', text: 'D' }
    const { rerender } = render(<List items={[a, b, c, d]} />)
    for (const key of ['a', 'b', 'c'])
      growOf(key).style.transitionDuration = '220ms'
    rerender(<List items={[d]} />)
    assert.deepEqual(rows(), [
      'a leaving:A',
      'b leaving:B',
      'c leaving:C',
      'd:D',
    ])
    fireEvent.transitionEnd(growOf('b'), { propertyName: 'grid-template-rows' })
    assert.deepEqual(rows(), ['a leaving:A', 'c leaving:C', 'd:D'])
    // An arrival among them goes in after the staying rows.
    rerender(<List items={[d, b]} />)
    assert.deepEqual(rows(), [
      'a leaving:A',
      'c leaving:C',
      'd:D',
      'b leaving:',
    ])
    fireEvent.transitionEnd(growOf('a'), { propertyName: 'grid-template-rows' })
    fireEvent.transitionEnd(growOf('c'), { propertyName: 'grid-template-rows' })
    assert.deepEqual(rows(), ['d:D', 'b leaving:'])
  })

  it('under Reduce Motion keeps a leaving row through a transitionend, until its pad’s animationend ends the fade', () => {
    const { rerender } = render(<List items={[a, b, c]} />)
    const padOf = (key: string): HTMLElement =>
      growOf(key).querySelector<HTMLElement>('.m-grow__pad')!
    padOf('b').style.animationDuration = '200ms'
    rerender(<List items={[a, c]} />)
    assert.deepEqual(rows(), ['a:A', 'b leaving:B', 'c:C'])
    fireEvent.transitionEnd(growOf('b'), { propertyName: 'grid-template-rows' })
    assert.deepEqual(rows(), ['a:A', 'b leaving:B', 'c:C'])
    fireEvent.animationEnd(padOf('b'))
    assert.deepEqual(rows(), ['a:A', 'c:C'])
  })

  it('drops a leaving row at once when its Reveal has nothing to wait for, and forgets it so it arrives again', async () => {
    const { rerender } = render(<List items={[a, b]} />)
    rerender(<List items={[a]} />)
    assert.deepEqual(rows(), ['a:A'])
    rerender(<List items={[a, b]} />)
    assert.deepEqual(rows(), ['a:A', 'b leaving:'])
    await frame()
    assert.deepEqual(rows(), ['a:A', 'b:B'])
  })

  it('keeps a key that comes back while it leaves, present again with its new value', () => {
    const { rerender } = render(<List items={[a, b]} />)
    growOf('b').style.transitionDuration = '220ms'
    rerender(<List items={[a]} />)
    assert.deepEqual(rows(), ['a:A', 'b leaving:B'])
    rerender(<List items={[a, { ...b, text: 'B again' }]} />)
    assert.deepEqual(rows(), ['a:A', 'b:B again'])
    assert.ok(growOf('b').hasAttribute('data-open'))
    // A late transitionend from the collapse forgets nothing.
    fireEvent.transitionEnd(growOf('b'), { propertyName: 'grid-template-rows' })
    assert.deepEqual(rows(), ['a:A', 'b:B again'])
  })

  it('never keeps a row that left before it opened', () => {
    const { rerender } = render(<List items={[a]} />)
    rerender(<List items={[a, b]} />)
    assert.deepEqual(rows(), ['a:A', 'b leaving:'])
    rerender(<List items={[a]} />)
    assert.deepEqual(rows(), ['a:A'])
  })
})

describe('Resize', () => {
  /** jsdom animates nothing: what the document says is running, until the test ends. */
  const animate = (running: () => Animation[]): void => {
    Object.assign(document, { getAnimations: running })
  }
  afterEach(() => {
    delete (document as { getAnimations?: unknown }).getAnimations
  })
  const box = (): HTMLElement =>
    document.querySelector<HTMLElement>('.m-resize')!

  it('moves from the old height to the new one, and back to auto only on its own height transitionend', () => {
    const { rerender } = render(
      <Resize>
        <div key="a" className="a">
          one
        </div>
      </Resize>,
    )
    const first = document.querySelector('.a')!
    assert.equal(resizeObservers.size > 0, true)
    act(() => triggerResize(first, 60))
    assert.equal(box().style.height, '')
    box().style.transitionDuration = '220ms'
    rerender(
      <Resize>
        <div key="b" className="b">
          two
        </div>
      </Resize>,
    )
    // The new content is held at the old height before it is laid out.
    assert.equal(box().style.height, '60px')
    assert.equal(box().hasAttribute('data-resizing'), true)
    const second = document.querySelector('.b')!
    act(() => triggerResize(second, 200))
    assert.equal(box().style.height, '200px')
    assert.equal(box().hasAttribute('data-resizing'), true)
    fireEvent.transitionEnd(second, { propertyName: 'height' })
    fireEvent.transitionEnd(box(), { propertyName: 'opacity' })
    assert.equal(box().style.height, '200px')
    fireEvent.transitionEnd(box(), { propertyName: 'height' })
    assert.equal(box().style.height, '')
    assert.equal(box().hasAttribute('data-resizing'), false)
  })

  it('holds a swap at its old size before any style is read, which could lay the page out', () => {
    const draw = (name: string): JSX.Element => (
      <Resize>
        <div key={name}>{name}</div>
      </Resize>
    )
    const { rerender } = render(draw('one'))
    act(() => triggerResize(box().firstElementChild!, 60))
    box().style.transitionDuration = '220ms'
    const real = window.getComputedStyle
    const heights: string[] = []
    window.getComputedStyle = (element, pseudo): CSSStyleDeclaration => {
      if (element === box()) heights.push(box().style.height)
      return real.call(window, element, pseudo)
    }
    try {
      rerender(draw('two'))
      assert.deepEqual(heights, ['60px'])
      assert.equal(box().hasAttribute('data-locked'), true)
      // With no transition it is let go at once.
      box().style.height = ''
      box().style.transitionDuration = ''
      rerender(draw('three'))
      assert.deepEqual(heights, ['60px', '60px'])
      assert.equal(box().style.height, '')
    } finally {
      window.getComputedStyle = real
    }
  })

  it('writes the old height, then the new one', () => {
    render(
      <Resize className="extra">
        <div className="a">one</div>
      </Resize>,
    )
    const content = document.querySelector('.a')!
    assert.equal(box().classList.contains('extra'), true)
    act(() => triggerResize(content, 60))
    box().style.transitionDuration = '220ms'
    const writes: string[] = []
    const style = box().style
    const set = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(style) as object,
      'height',
    )
    Object.defineProperty(style, 'height', {
      configurable: true,
      get: () => set?.get?.call(style) as string,
      set: (next: string) => {
        writes.push(next)
        set?.set?.call(style, next)
      },
    })
    act(() => triggerResize(content, 120))
    assert.deepEqual(writes, ['60px', '120px'])
  })

  it('lets go when it is sent back to the size it is still drawn at, whose transition the browser drops', () => {
    const { rerender } = render(
      <Resize>
        <p>content</p>
      </Resize>,
    )
    const content = screen.getByText('content')
    act(() => triggerResize(content, 40))
    let running: Array<Partial<CSSTransition>> = []
    Object.assign(box(), { getAnimations: () => running })
    box().style.transitionDuration = '220ms'
    act(() => triggerResize(content, 20))
    assert.equal(box().style.height, '20px')
    // Still moving, to a new size: followed.
    running = [{ transitionProperty: 'height', playState: 'running' }]
    act(() => triggerResize(content, 30))
    assert.equal(box().style.height, '30px')
    // Back before a frame was drawn: no transition is left to end.
    running = []
    act(() => triggerResize(content, 40))
    assert.equal(box().style.height, '')
    assert.equal(box().hasAttribute('data-resizing'), false)
    rerender(<Resize />)
  })

  it('marks a box from its first swap on, not as it is first drawn', () => {
    const draw = (key: string): JSX.Element => (
      <Resize>
        <div key={key} className={key} />
      </Resize>
    )
    const { rerender } = render(draw('a'))
    act(() => triggerResize(document.querySelector('.a')!, 80))
    assert.equal(box().hasAttribute('data-swapped'), false)
    rerender(draw('b'))
    assert.equal(box().hasAttribute('data-swapped'), true)
  })

  it('lets go of a swap whose new content is as tall as the old', () => {
    const draw = (key: string): JSX.Element => (
      <Resize>
        <div key={key} className={key}>
          {key}
        </div>
      </Resize>
    )
    const { rerender } = render(draw('a'))
    act(() => triggerResize(document.querySelector('.a')!, 80))
    box().style.transitionDuration = '220ms'
    rerender(draw('b'))
    assert.equal(box().style.height, '80px')
    act(() => triggerResize(document.querySelector('.b')!, 80))
    assert.equal(box().style.height, '')
    assert.equal(box().hasAttribute('data-resizing'), false)
  })

  it('fades the swapped-out content out over the new, where it was, until its fade ends', () => {
    const style = document.createElement('style')
    style.textContent =
      '.m-resize > [data-ghost] { animation-duration: 100ms; }'
    document.head.append(style)
    try {
      const draw = (key: string): JSX.Element => (
        <Resize>
          <div key={key} className={key}>
            <button type="button">{key}</button>
          </div>
        </Resize>
      )
      const { rerender } = render(draw('a'))
      const old = document.querySelector('.a')!
      act(() => triggerResize(old, 80))
      box().style.transitionDuration = '220ms'
      rerender(draw('b'))
      // Kept in the box after the new content, out of reach, and not observed.
      assert.deepEqual(
        [...box().children].map((child) => child.className),
        ['b', 'a'],
      )
      const ghost = old as HTMLElement
      assert.equal(ghost.dataset.ghost, '')
      assert.equal(ghost.getAttribute('aria-hidden'), 'true')
      assert.equal(ghost.inert, true)
      assert.equal(screen.queryByRole('button', { name: 'a' }), null)
      triggerResize(ghost, 500)
      act(() => triggerResize(document.querySelector('.b')!, 120))
      assert.equal(box().style.height, '120px')
      // A fade bubbling from inside it does not end it; its own does.
      fireEvent.animationEnd(ghost.querySelector('button')!)
      assert.equal(ghost.isConnected, true)
      fireEvent.animationEnd(ghost)
      assert.equal(ghost.isConnected, false)
      assert.deepEqual(
        [...box().children].map((child) => child.className),
        ['b'],
      )
    } finally {
      style.remove()
    }
  })

  it('keeps no swapped-out content on a hidden page, whose animations never end', () => {
    const style = document.createElement('style')
    style.textContent =
      '.m-resize > [data-ghost] { animation-duration: 100ms; }'
    document.head.append(style)
    let hidden = true
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    })
    try {
      const draw = (key: string): JSX.Element => (
        <Resize>
          <div key={key} className={key}>
            {key}
          </div>
        </Resize>
      )
      const { rerender } = render(draw('a'))
      act(() => triggerResize(document.querySelector('.a')!, 80))
      box().style.transitionDuration = '220ms'
      for (const key of ['b', 'c', 'd']) rerender(draw(key))
      assert.equal(box().children.length, 1)
      // The box still moves from its old size once the page shows.
      assert.equal(box().style.height, '80px')
      hidden = false
      rerender(draw('e'))
      assert.equal(box().children.length, 2)
    } finally {
      style.remove()
      Reflect.deleteProperty(document, 'hidden')
    }
  })

  it('begins every swap of a commit together: every size held, then the reads', () => {
    const style = document.createElement('style')
    style.textContent =
      '.m-resize { transition-duration: 220ms; } .m-resize > [data-ghost] { animation-duration: 100ms; }'
    document.head.append(style)
    const read = window.getComputedStyle
    try {
      const draw = (key: string): JSX.Element => (
        <>
          {[1, 2, 3].map((cell) => (
            <Resize key={cell}>
              <div key={key} className={`${key}${cell}`}>
                {key}
              </div>
            </Resize>
          ))}
        </>
      )
      const { rerender } = render(draw('a'))
      for (const cell of [1, 2, 3])
        act(() => triggerResize(document.querySelector(`.a${cell}`)!, 80))
      const boxes = [...document.querySelectorAll<HTMLElement>('.m-resize')]
      /** At each read: how many boxes are held, and how many ghosts are in. */
      const seen: string[] = []
      const spy: typeof read = (element) => {
        seen.push(
          `${boxes.filter((one) => one.style.height !== '').length} held, ${document.querySelectorAll('[data-ghost]').length} ghosts`,
        )
        return read.call(window, element)
      }
      window.getComputedStyle = spy
      rerender(draw('b'))
      assert.deepEqual(seen, [
        ...Array.from({ length: 3 }, () => '3 held, 0 ghosts'),
        ...Array.from({ length: 3 }, () => '3 held, 3 ghosts'),
      ])
      assert.deepEqual(
        boxes.map((one) => one.children.length),
        [2, 2, 2],
      )
    } finally {
      style.remove()
      window.getComputedStyle = read
    }
  })

  it('drops the swapped-out content at once when it has no fade (no styles)', () => {
    const draw = (key: string): JSX.Element => (
      <Resize>
        <div key={key} className={key}>
          {key}
        </div>
      </Resize>
    )
    const { rerender } = render(draw('a'))
    act(() => triggerResize(document.querySelector('.a')!, 80))
    box().style.transitionDuration = '220ms'
    rerender(draw('b'))
    assert.equal(document.querySelector('.a'), null)
    box().style.transitionDuration = '0s'
    rerender(draw('c'))
    assert.equal(document.querySelector('.b'), null)
  })

  it('cross-fades a swap under Reduce Motion, the height going straight to the new content’s', () => {
    const style = document.createElement('style')
    style.textContent =
      '.m-resize > [data-ghost] { animation-duration: 100ms; }'
    document.head.append(style)
    try {
      const draw = (key: string): JSX.Element => (
        <Resize>
          <div key={key} className={key}>
            {key}
          </div>
        </Resize>
      )
      const { rerender } = render(draw('a'))
      const old = document.querySelector('.a') as HTMLElement
      act(() => triggerResize(old, 80))
      // Reduce Motion: no height transition, only the fades.
      box().style.transitionDuration = '0s'
      rerender(draw('b'))
      // The old content stays over the new one while it fades out ...
      assert.deepEqual(
        [...box().children].map((child) => child.className),
        ['b', 'a'],
      )
      assert.equal(old.dataset.ghost, '')
      assert.equal(old.inert, true)
      // ... and the box's height is not held at the old content's.
      assert.equal(box().style.height, '')
      assert.equal(box().hasAttribute('data-resizing'), false)
      act(() => triggerResize(document.querySelector('.b')!, 40))
      assert.equal(box().style.height, '')
      assert.equal(box().hasAttribute('data-resizing'), false)
      fireEvent.animationEnd(old)
      assert.equal(old.isConnected, false)
      assert.deepEqual(
        [...box().children].map((child) => child.className),
        ['b'],
      )
    } finally {
      style.remove()
    }
  })

  it('with axis="width" is inline, and moves from the old width to the new one, leaving its height alone', () => {
    const style = document.createElement('style')
    style.textContent =
      '.m-resize > [data-ghost] { animation-duration: 100ms; }'
    document.head.append(style)
    try {
      const draw = (key: string): JSX.Element => (
        <Resize axis="width" className="extra">
          <span key={key} className={key}>
            {key}
          </span>
        </Resize>
      )
      const { rerender } = render(draw('a'))
      assert.deepEqual(
        [...box().classList],
        ['m-resize', 'm-resize--width', 'extra'],
      )
      const old = document.querySelector('.a') as HTMLElement
      act(() => triggerResize(old, 20, 48))
      assert.equal(box().style.width, '')
      box().style.transitionDuration = '220ms'
      rerender(draw('b'))
      // Held at the old width, the old value fading out over the new one.
      assert.equal(box().style.width, '48px')
      assert.equal(box().style.height, '')
      assert.equal(old.dataset.ghost, '')
      act(() => triggerResize(document.querySelector('.b')!, 20, 60))
      assert.equal(box().style.width, '60px')
      assert.equal(box().style.height, '')
      fireEvent.transitionEnd(box(), { propertyName: 'height' })
      assert.equal(box().style.width, '60px')
      fireEvent.transitionEnd(box(), { propertyName: 'width' })
      assert.equal(box().style.width, '')
      assert.equal(box().hasAttribute('data-resizing'), false)
      fireEvent.animationEnd(old)
      assert.equal(old.isConnected, false)
    } finally {
      style.remove()
    }
  })

  it('with axis="width" keeps content that wraps as wide as its line lets it, from the swap to its end, and does not chase one that stays', () => {
    const style = document.createElement('style')
    style.textContent =
      '.m-resize > [data-ghost] { animation-duration: 100ms; } .b { width: 120px; }'
    document.head.append(style)
    try {
      const draw = (key: string): JSX.Element => (
        <Resize axis="width">
          <span key={key} className={key}>
            {key}
          </span>
        </Resize>
      )
      const room = (): string => box().style.getPropertyValue('--m-room')
      const { rerender } = render(draw('a'))
      const old = document.querySelector('.a') as HTMLElement
      act(() => triggerResize(old, 20, 48))
      box().style.transitionDuration = '220ms'
      rerender(draw('b'))
      assert.equal(box().style.width, '48px')
      assert.equal(room(), '120.05px')
      assert.equal(old.style.maxWidth, '48.05px')
      act(() => triggerResize(document.querySelector('.b')!, 40, 120))
      assert.equal(box().style.width, '120px')
      fireEvent.transitionEnd(box(), { propertyName: 'width' })
      assert.equal(room(), '')
      // The window narrows: the same content wraps again, at once.
      act(() => triggerResize(document.querySelector('.b')!, 60, 90))
      assert.equal(box().style.width, '')
      assert.equal(box().hasAttribute('data-resizing'), false)
      // One that swaps mid-move is as wide as it asks.
      rerender(draw('a'))
      rerender(draw('b'))
      assert.equal(box().style.width, '90px')
      assert.equal(room(), '')
    } finally {
      style.remove()
    }
  })

  it('reads no layout on a keyed swap or mid-move, writing the new size alone, and never looks for nested motion on a width', () => {
    const draw = (key: string): JSX.Element => (
      <Resize axis="width">
        <span key={key} className={key}>
          {key}
        </span>
      </Resize>
    )
    const { rerender } = render(draw('a'))
    act(() => triggerResize(document.querySelector('.a')!, 20, 48))
    box().style.transitionDuration = '220ms'
    const element = box() as HTMLElement & {
      getAnimations: (options?: GetAnimationsOptions) => Animation[]
    }
    let layouts = 0
    element.getBoundingClientRect = (): DOMRect => {
      layouts++
      return { width: 50 } as DOMRect
    }
    Object.defineProperty(element, 'offsetHeight', {
      configurable: true,
      get: () => {
        layouts++
        return 20
      },
    })
    let scans = 0
    animate(() => {
      scans++
      return []
    })
    // The box's own width, on its way.
    element.getAnimations = (): Animation[] => [
      { transitionProperty: 'width' } as unknown as Animation,
    ]
    const writes: string[] = []
    const style = element.style
    const set = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(style) as object,
      'width',
    )
    Object.defineProperty(style, 'width', {
      configurable: true,
      get: () => set?.get?.call(style) as string,
      set: (next: string) => {
        writes.push(next)
        set?.set?.call(style, next)
      },
    })
    // The swap locks the old width, and the observer writes the new one.
    rerender(draw('b'))
    act(() => triggerResize(document.querySelector('.b')!, 20, 60))
    assert.deepEqual(writes, ['48px', '60px'])
    // Mid-move, another swap's new width is written alone.
    rerender(draw('c'))
    act(() => triggerResize(document.querySelector('.c')!, 20, 30))
    assert.deepEqual(writes, ['48px', '60px', '30px'])
    assert.equal(layouts, 0)
    assert.equal(scans, 0)
  })

  it('watches every Resize with one observer and looks for motion once however many boxes report, the inner ones moving first', () => {
    const draw = (cards: number, inner: string): JSX.Element => (
      <Resize className="page">
        <div className="page-content">
          {Array.from({ length: cards }, (_, n) => (
            <Resize key={n} className="card">
              <div className="card-content">
                <Resize className="value">
                  <div className="value-content" key={n === 0 ? inner : ''} />
                </Resize>
              </div>
            </Resize>
          ))}
        </div>
      </Resize>
    )
    const before = resizeObservers.size
    const { rerender, unmount } = render(draw(3, 'a'))
    assert.equal(resizeObservers.size, before + 1)
    const observer = [...resizeObservers].at(-1)!
    assert.equal(observer.targets.size, 7)
    // One whose content is new is observed after the boxes around it.
    rerender(draw(3, 'b'))
    const all = (name: string): HTMLElement[] => [
      ...document.querySelectorAll<HTMLElement>(name),
    ]
    const report = (height: number): void =>
      act(() =>
        observer.report(
          ['.page-content', '.card-content', '.value-content'].flatMap((name) =>
            all(name).map((target) => ({ target, height })),
          ),
        ),
      )
    report(40)
    for (const element of all('.m-resize'))
      element.style.transitionDuration = '220ms'
    let scans = 0
    animate(() => {
      scans++
      return []
    })
    report(60)
    assert.equal(scans, 1)
    // Each value moves; what is around it follows it as drawn.
    assert.deepEqual(
      all('.m-resize').map((element) => element.style.height),
      ['', '', '60px', '', '60px', '', '60px'],
    )
    unmount()
    assert.equal(resizeObservers.size, before)
  })

  it('follows content that is itself moving its height, as drawn, instead of chasing it', () => {
    render(
      <Resize>
        <div className="a">
          <div className="m-grow">inner</div>
        </div>
      </Resize>,
    )
    const content = document.querySelector('.a')!
    const inner = document.querySelector('.m-grow')!
    act(() => triggerResize(content, 60))
    box().style.transitionDuration = '220ms'
    const moving = (
      property: string,
      target: Element,
      playState = 'running',
    ): Animation =>
      ({
        transitionProperty: property,
        effect: { target },
        playState,
      }) as unknown as Animation
    let animations: Animation[] = [moving('grid-template-rows', inner)]
    const element = box() as HTMLElement & {
      getAnimations: () => Animation[]
    }
    // Asked for itself alone, the box is on its way too.
    element.getAnimations = (): Animation[] => [moving('height', element)]
    animate(() => animations)
    // A Reveal growing inside: each frame's height is followed at auto.
    for (const height of [70, 90, 140]) {
      act(() => triggerResize(content, height))
      assert.equal(box().style.height, '')
      assert.equal(box().hasAttribute('data-resizing'), false)
    }
    // A nested Resize's own height transition is followed the same way.
    animations = [moving('height', inner)]
    act(() => triggerResize(content, 180))
    assert.equal(box().style.height, '')
    // So is the step it ends on, in the frame its transition has finished.
    animations = []
    act(() => triggerResize(content, 186))
    assert.equal(box().style.height, '')
    assert.equal(box().hasAttribute('data-resizing'), false)
    // Its own transition, a finished one, a fade or a colour is no such motion.
    for (const other of [
      moving('height', box()),
      moving('height', inner, 'finished'),
      moving('opacity', inner),
      {
        effect: { target: inner },
        playState: 'running',
      } as unknown as Animation,
    ]) {
      animations = [other]
      box().style.height = ''
      act(() => triggerResize(content, 100))
      act(() => triggerResize(content, 200))
      assert.equal(box().style.height, '200px')
      fireEvent.transitionEnd(box(), { propertyName: 'height' })
    }
  })

  it('goes on to each new height when its content begins to move while it is on its way', () => {
    const draw = (key: string): JSX.Element => (
      <Resize>
        <div key={key} className={key}>
          <div className="m-resize">inner</div>
        </div>
      </Resize>
    )
    const { rerender } = render(draw('a'))
    act(() => triggerResize(document.querySelector('.a')!, 60))
    box().style.transitionDuration = '220ms'
    rerender(draw('b'))
    const content = document.querySelector('.b')!
    act(() => triggerResize(content, 200))
    assert.equal(box().style.height, '200px')
    // What was being read arrives: a swap inside eases while this one does.
    const moving = (target: Element): Animation =>
      ({
        transitionProperty: 'height',
        effect: { target },
        playState: 'running',
      }) as unknown as Animation
    const element = box() as HTMLElement & {
      getAnimations: (options?: GetAnimationsOptions) => Animation[]
    }
    const inner = content.querySelector('.m-resize')!
    let animations = [moving(element), moving(inner)]
    element.getAnimations = (): Animation[] => animations
    animate(() => animations)
    for (const height of [190, 188]) {
      act(() => triggerResize(content, height))
      assert.equal(box().style.height, `${height}px`)
      assert.equal(box().hasAttribute('data-resizing'), true)
    }
    // So is the step it ends on, and this one then settles.
    animations = [moving(element)]
    act(() => triggerResize(content, 187))
    assert.equal(box().style.height, '187px')
    fireEvent.transitionEnd(box(), { propertyName: 'height' })
    assert.equal(box().style.height, '')
    assert.equal(box().hasAttribute('data-resizing'), false)
  })

  it('follows a new width’s height at once, and eases to it only when already moving', () => {
    const draw = (key: string): JSX.Element => (
      <Resize>
        <div key={key} className={key}>
          {key}
        </div>
      </Resize>
    )
    const { rerender } = render(draw('a'))
    const content = document.querySelector('.a')!
    act(() => triggerResize(content, 60, 300))
    box().style.transitionDuration = '220ms'
    // A narrower window wraps the text once more: no ease cuts its last line.
    act(() => triggerResize(content, 80, 200))
    assert.equal(box().style.height, '')
    assert.equal(box().hasAttribute('data-resizing'), false)
    // New text at the same width eases from the height the window gave it.
    act(() => triggerResize(content, 100, 200))
    assert.equal(box().style.height, '100px')
    // A window resized during that ease moves its end.
    act(() => triggerResize(content, 120, 180))
    assert.equal(box().style.height, '120px')
    assert.equal(box().hasAttribute('data-resizing'), true)
    fireEvent.transitionEnd(box(), { propertyName: 'height' })
    assert.equal(box().style.height, '')
    // A swap eases whatever width its new content has.
    rerender(draw('b'))
    act(() => triggerResize(document.querySelector('.b')!, 40, 90))
    assert.equal(box().style.height, '40px')
    fireEvent.transitionEnd(box(), { propertyName: 'height' })
    assert.equal(box().style.height, '')
  })

  it('stays at auto with no transition, and stops observing when removed', () => {
    const { unmount } = render(
      <Resize>
        <div className="a">one</div>
      </Resize>,
    )
    const content = document.querySelector('.a')!
    act(() => triggerResize(content, 60))
    act(() => triggerResize(content, 160))
    assert.equal(box().style.height, '')
    const before = resizeObservers.size
    unmount()
    assert.equal(resizeObservers.size, before - 1)
  })
})

describe('PlatformMark', () => {
  it('U9 draws each platform’s mark, silent to assistive tech', () => {
    for (const name of ['apple', 'linux', 'windows', 'android'] as const) {
      const { container, unmount } = render(<PlatformMark name={name} />)
      const mark = container.querySelector('.m-mark')!
      assert.equal(mark.getAttribute('aria-hidden'), 'true')
      if (name === 'android') assert.equal(mark.textContent, glyph('android'))
      else assert(mark.querySelector('path')!.getAttribute('d')!.length > 50)
      unmount()
    }
  })
})

describe('The controls of a filter', () => {
  it('U11 names a filter button with its count, which it keeps while it leaves', () => {
    let opened = 0
    const button = (active: number, more = {}): JSX.Element => (
      <FilterButton
        active={active}
        label="Filters"
        onOpen={() => (opened += 1)}
        {...more}
      />
    )
    const { rerender } = render(button(0))
    const the = screen.getByRole('button')
    const badge = (): string =>
      the.querySelector('.m-badge .m-arrive:not([data-ghost])')!.textContent!
    assert.equal(the.getAttribute('aria-label'), 'Filters')
    assert(!the.hasAttribute('data-on') && !the.hasAttribute('aria-haspopup'))
    assert(the.classList.contains('m-btn--icon'))
    rerender(button(3, { text: 'Filters', dialog: true }))
    assert.equal(the.getAttribute('aria-label'), 'Filters, 3 active')
    assert.equal(the.getAttribute('aria-haspopup'), 'dialog')
    assert(
      the.hasAttribute('data-on') && !the.classList.contains('m-btn--icon'),
    )
    assert(the.textContent!.includes('Filters'))
    assert.equal(badge(), '3')
    rerender(button(0))
    assert(!the.hasAttribute('data-on'))
    assert.equal(badge(), '3', 'the last number leaves with it')
    fireEvent.click(the)
    assert.equal(opened, 1)
    rerender(button(0, { disabled: true }))
    assert.equal(the.getAttribute('aria-disabled'), 'true')
    fireEvent.click(the)
    assert.equal(opened, 1)
  })

  it('U11 searches as it is typed in', () => {
    const typed: string[] = []
    render(
      <SearchInput
        label="Find a thing"
        placeholder="Name"
        value=""
        onChange={(text) => typed.push(text)}
        className="example"
      />,
    )
    const field = screen.getByRole('searchbox', { name: 'Find a thing' })
    assert.equal(field.getAttribute('placeholder'), 'Name')
    assert(field.closest('.m-affix')!.classList.contains('example'))
    fireEvent.change(field, { target: { value: 'ab' } })
    assert.deepEqual(typed, ['ab'])
  })

  it('U11 switches, and says what the switch does', () => {
    const turned: boolean[] = []
    const toggle = (checked: boolean, help?: string): JSX.Element => (
      <ToggleInput
        label="Example setting"
        checked={checked}
        onChange={(on) => turned.push(on)}
        help={help}
      />
    )
    const { rerender } = render(toggle(false, 'What it does.'))
    const the = screen.getByRole<HTMLInputElement>('switch', {
      name: 'Example setting',
    })
    assert.equal(
      document.getElementById(the.getAttribute('aria-describedby')!)!
        .textContent,
      'What it does.',
    )
    fireEvent.click(the)
    rerender(toggle(true))
    assert(the.checked && !the.hasAttribute('aria-describedby'))
    fireEvent.click(the)
    assert.deepEqual(turned, [true, false])
  })

  it('U11 discloses a group in a Reveal, and holds nothing of it once closed', () => {
    function Group(): JSX.Element {
      const [open, setOpen] = useState(false)
      return (
        <Disclosure title="Example group" open={open} onToggle={setOpen}>
          <button>Inside</button>
        </Disclosure>
      )
    }
    render(<Group />)
    const head = screen.getByRole('button', { name: 'Example group' })
    screen.getByRole('region', { name: 'Example group' })
    assert.equal(head.getAttribute('aria-expanded'), 'false')
    assert.equal(screen.queryByText('Inside'), null)
    fireEvent.click(head)
    assert.equal(head.getAttribute('aria-expanded'), 'true')
    assert(screen.getByText('Inside').closest('.m-grow[data-open]') != null)
    fireEvent.click(head)
    assert.equal(screen.queryByText('Inside'), null)
  })
})
