import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, it } from 'mocha'
import type { StatusInfo } from '../../shared/api/index.js'
import { resetAppearance } from '../hooks/useAppearance.js'
import {
  dashboard,
  masterStatus,
  matchMedia,
  narrow,
  nodeInfo,
  renderApp,
  sessionFor,
  setClock,
  shellReplies,
  until,
  where,
  type Harness,
} from '../test/render.js'
import { FakePushBrowser, FakePushMaster, KEY } from '../test/push.js'
import { overviewFixture, runsFixture } from '../test/projects.js'
import { PUSH_STORE } from '../push/pushClient.js'
import { settingsReplies } from '../test/settings.js'
import { triggerResize } from '../test/setup.js'
import { APPEARANCE_KEY } from '../theme/theme-boot.js'
import { glyph } from '../ui/icons.js'
import { opensPalette } from './AppShell.js'
import { workersLabel, workersStatus } from './ClusterChips.js'
import { liveStatus } from './LiveFooter.js'
import { keyedItems, notificationsName } from './Notifications.js'

afterEach(() => {
  cleanup()
  localStorage.clear()
  resetAppearance()
  delete document.documentElement.dataset.theme
  document.title = ''
})

/** Waits for the signed-in page's h1. */
const page = async (name: string | RegExp): Promise<HTMLElement> =>
  await screen.findByRole('heading', { level: 1, name })

const sidebar = (): HTMLElement =>
  document.querySelector<HTMLElement>('.m-sidebar')!
const rail = (): HTMLElement => document.querySelector<HTMLElement>('.m-rail')!
const tabbar = (): HTMLElement =>
  document.querySelector<HTMLElement>('.m-tabbar')!
const texts = (nodes: Iterable<Element>): string[] =>
  [...nodes].map((node) => node.textContent!.trim())

describe('The app shell’s navigation per node and role', () => {
  it('gives an administrator on the master every destination, by section, in the sidebar, rail and tab bar', async () => {
    renderApp({ path: '/nodes' })
    await page('Nodes')
    assert.deepEqual(texts(sidebar().querySelectorAll('.m-sidebar__label')), [
      'Build',
      'Distribute',
      'Cluster',
      'Admin',
      'Projects',
    ])
    assert.deepEqual(
      texts(sidebar().querySelectorAll('nav .m-navitem')).map((text) =>
        text.slice(1),
      ),
      [
        'Projects & apps',
        'Artifacts',
        'Install apps',
        'Devices',
        'Topology',
        'Cloud',
        'Nodes',
        'Test devices',
        'Logs',
        'People',
        'Groups',
        'Settings',
        'Backups',
      ],
    )
    const current = sidebar().querySelector('[aria-current="page"]')!
    assert.equal(current.textContent!.slice(1), 'Nodes')
    assert.equal(rail().querySelectorAll('.m-rail__item').length, 13)
    assert.equal(
      rail().querySelector('[aria-current="page"]')!.textContent!.slice(1),
      'Nodes',
    )
    assert.equal(
      within(rail())
        .getByRole('link', { name: 'Projects & apps' })
        .textContent!.slice(1),
      'Projects',
    )
    // Narrow: Projects, Install and More, which holds the rest and is current for them.
    assert.deepEqual(
      texts(tabbar().querySelectorAll('.m-tabbar__platter > *')).map((text) =>
        text.slice(1),
      ),
      ['Projects', 'Install', 'More'],
    )
    const more = within(tabbar()).getByRole('button', { name: 'More' })
    assert.equal(more.getAttribute('aria-current'), 'page')
    await act(async () => more.click())
    const sheet = screen.getByRole('dialog', { name: 'More' })
    assert.deepEqual(texts(sheet.querySelectorAll('.m-list__title')), [
      'Artifacts',
      'Devices',
      'Topology',
      'Cloud',
      'Nodes',
      'Test devices',
      'Logs',
      'People',
      'Groups',
      'Settings',
      'Backups',
    ])
    assert.equal(
      within(sheet)
        .getByRole('link', { name: 'Nodes' })
        .getAttribute('aria-current'),
      'page',
    )
    // People hashes passwords: it is entered by a full load, under its own CSP.
    const people = within(sheet).getByRole('link', { name: 'People' })
    assert.equal(people.getAttribute('href'), '/people')
    await act(async () =>
      within(sheet).getByRole('link', { name: 'Groups' }).click(),
    )
    await page('Groups')
    assert.equal(screen.queryByRole('dialog'), null)
    assert.equal(where.path, '/groups')
  })

  it('gives a tester on the host only Install apps, Devices and Test devices, three tabs and no More, and sends them home to Install apps', async () => {
    renderApp({
      node: nodeInfo('host'),
      replies: shellReplies('tester', 'host'),
      path: '/',
    })
    await page('Install apps')
    await until(
      () => /^\/apps\?platform=\w+$/.test(where.path),
      'Install apps naming the platform',
    )
    assert.deepEqual(texts(sidebar().querySelectorAll('.m-sidebar__label')), [
      'Distribute',
      'Cluster',
    ])
    assert.equal(
      sidebar().querySelector('.m-sidebar__node')!.textContent!.slice(1),
      'Host',
    )
    assert.deepEqual(
      texts(tabbar().querySelectorAll('.m-tabbar__platter > *')).map((text) =>
        text.slice(1),
      ),
      ['Install', 'Devices', 'Test'],
    )
    assert.equal(within(tabbar()).queryByRole('button', { name: 'More' }), null)
    assert.equal(document.querySelector('.m-topbar__chips'), null)
  })

  it('sends a developer home to Install apps on the host, with five destinations and Artifacts, Devices and Test devices in More', async () => {
    renderApp({
      node: nodeInfo('host'),
      replies: shellReplies('developer', 'host', {
        '/api/v2/catalog/apps': { apps: [], platforms: [] },
      }),
      path: '/',
    })
    await page('Install apps')
    await until(() => /^\/apps\?platform=\w+$/.test(where.path), 'Install apps')
    assert.equal(sidebar().querySelectorAll('nav .m-navitem').length, 5)
    assert.deepEqual(
      texts(tabbar().querySelectorAll('.m-tabbar__platter > *')).map((text) =>
        text.slice(1),
      ),
      ['Projects', 'Install', 'More'],
    )
  })

  it('shows the brand, version and node in the sidebar, and the projects with a live dot while one runs', async () => {
    renderApp({
      path: '/projects/fixture/runs',
      replies: shellReplies('developer', 'master', {
        '/api/v2/dashboard': dashboard([
          { slug: 'fixture', name: 'Fixture', running: 2 },
          { slug: 'website', name: 'website' },
        ]),
        '/api/v2/projects/fixture/overview': overviewFixture(),
        '/api/v2/projects/fixture/runs': runsFixture(),
      }),
    })
    await page('Fixture')
    assert.equal(
      sidebar().querySelector('.m-sidebar__brand')!.textContent,
      'Masonv0.6.0',
    )
    assert.equal(
      sidebar().querySelector('.m-sidebar__node')!.textContent!.slice(1),
      'Master',
    )
    await until(
      () => sidebar().querySelectorAll('.m-navitem--project').length === 2,
      'the projects',
    )
    const fixture = within(sidebar()).getByRole('link', { name: /Fixture/ })
    assert.equal(fixture.getAttribute('href'), '/projects/fixture')
    assert.equal(fixture.getAttribute('aria-current'), 'page')
    within(fixture).getByRole('img', { name: '2 runs running' })
    const website = within(sidebar()).getByRole('link', { name: /website/ })
    assert.equal(website.querySelector('.m-navitem__mark')!.textContent, 'W')
    assert.equal(website.querySelector('.m-dot--live'), null)
    // Inside a project, Projects & apps is not also current in the sidebar.
    assert.equal(sidebar().querySelector('nav [aria-current]'), null)
    assert.equal(
      rail().querySelector('[aria-current]')!.textContent!.slice(1),
      'Projects',
    )
    assert.equal(
      sidebar().querySelector('.m-sidebar__foot .m-t-mono-sm')!.textContent,
      'master 0.6.0',
    )
  })

  it('lists one running run in the singular, and no projects for a tester', async () => {
    renderApp({
      path: '/projects',
      replies: shellReplies('developer', 'master', {
        '/api/v2/dashboard': dashboard([
          { slug: 'fixture', name: 'Fixture', running: 1 },
        ]),
      }),
    })
    await screen.findByRole('img', { name: '1 run running' })
    cleanup()
    renderApp({ path: '/apps', replies: shellReplies('tester') })
    await page('Install apps')
    assert.equal(sidebar().querySelector('.m-navitem--project'), null)
  })
})

describe('The live footer', () => {
  it('says Connecting…, Live, Reconnecting… and Offline as this browser’s socket goes', async () => {
    const app = renderApp({ path: '/projects' })
    await page('Projects & apps')
    const foot = (): string =>
      sidebar()
        .querySelector('.m-sidebar__foot .m-status')!
        .textContent!.replace(glyph('sync'), '')
    assert.equal(foot(), 'Connecting…')
    // The shell opens its socket once it has subscribed.
    await until(() => app.live.sockets.length > 0, 'the live socket')
    await act(async () => app.live.socket.accept())
    assert.equal(foot(), 'Live')
    assert(sidebar().querySelector('.m-sidebar__foot .m-dot--live') != null)
    await act(async () => app.live.socket.drop(1006))
    assert.equal(foot(), 'Reconnecting…')
    await act(async () => void app.live.tick())
    await act(async () => app.live.socket.drop(1008))
    assert.equal(foot().replace(glyph('circle'), ''), 'Offline')
  })

  it('says Master unreachable on a host whose link is down', async () => {
    renderApp({
      node: nodeInfo('host'),
      path: '/projects',
      replies: shellReplies('developer', 'host', {
        '/api/v2/status': {
          node: 'host',
          link: { online: false, maintenance: false },
          banners: [],
        },
      }),
    })
    await page('Projects & apps')
    await until(
      () =>
        /Master unreachable/.test(
          sidebar().querySelector('.m-sidebar__foot')!.textContent!,
        ),
      'the footer',
    )
    assert.match(
      sidebar().querySelector('.m-sidebar__foot .m-status')!.className,
      /m-status--warning/,
    )
  })

  it('notices the master go while a host page is open: /live stops, so the shell reads its status again', async () => {
    const status = (online: boolean): StatusInfo => ({
      node: 'host',
      link: { online, maintenance: false },
      banners: online
        ? []
        : [{ kind: 'offline', text: 'This host shows what it last synced.' }],
    })
    const app = renderApp({
      node: nodeInfo('host'),
      path: '/projects',
      replies: shellReplies('developer', 'host', {
        '/api/v2/status': status(true),
      }),
    })
    await page('Projects & apps')
    // The shell opens its socket once it has subscribed.
    await until(() => app.live.sockets.length > 0, 'the live socket')
    await act(async () => app.live.socket.accept())
    await act(async () =>
      app.live.socket.frame({
        key: 'shell-status',
        event: 'status',
        data: status(true),
      }),
    )
    const foot = (): string =>
      sidebar().querySelector('.m-sidebar__foot')!.textContent!
    assert.match(foot(), /Live/)
    // The host refuses /live while its master is unreachable.
    const reads = (): number =>
      app.node.requests.filter((r) => r === 'GET /api/v2/status').length
    const before = reads()
    app.node.set('/api/v2/status', status(false))
    await act(async () => app.live.socket.drop(1006))
    await until(() => /Master unreachable/.test(foot()), 'the footer')
    assert(reads() > before)
    await until(
      () => /The master is unreachable/.test(document.body.textContent!),
      'the banner',
    )
    // Back on /live, its status frames lead again.
    await act(async () => void app.live.tick())
    await act(async () => app.live.socket.accept())
    await act(async () =>
      app.live.socket.frame({
        key: 'shell-status',
        event: 'status',
        data: status(true),
      }),
    )
    await until(() => /Live/.test(foot()), 'Live again')
  })

  it('keeps the last status /live sent when the socket drops, until a later read answers', async () => {
    const status = (text?: string): StatusInfo => ({
      ...masterStatus,
      banners: text == null ? [] : [{ kind: 'backup', text }],
    })
    const app = renderApp({
      path: '/projects',
      replies: shellReplies('admin', 'master', {
        '/api/v2/status': status('As the page opened'),
      }),
    })
    await page('Projects & apps')
    const shows = (text: string): boolean =>
      document.body.textContent!.includes(text)
    await until(() => shows('As the page opened'), 'the first read')
    await act(async () => app.live.socket.accept())
    await act(async () =>
      app.live.socket.frame({
        key: 'shell-status',
        event: 'status',
        data: status(),
      }),
    )
    await until(() => !shows('As the page opened'), 'the frame')
    // The master restarts: nothing answers, and what it said last stands.
    app.node.set('/api/v2/status', { status: 502, body: { error: 'down' } })
    await act(async () => app.live.socket.drop(1006))
    await act(async () => await new Promise((done) => setTimeout(done, 40)))
    assert(!shows('As the page opened'))
    // A read answered while /live is down leads, and stays once it is back
    // until the next frame.
    app.node.set('/api/v2/status', status('Since then'))
    const again = async (): Promise<void> => {
      await act(async () => void app.live.tick())
      await act(async () => app.live.socket.accept())
    }
    await again()
    await act(async () => app.live.socket.drop(1006))
    await until(() => shows('Since then'), 'the read while it is down')
    await again()
    assert(shows('Since then'))
  })

  it('names every state', () => {
    assert.deepEqual(liveStatus('unavailable', false), {
      status: 'live_unavailable',
      label: 'Live updates unavailable',
    })
    assert.deepEqual(liveStatus('open', true), {
      status: 'unreachable',
      label: 'Master unreachable',
    })
  })
})

describe('The top bar', () => {
  it('shows both cluster chips and the compact one to a developer on the master, linking to Nodes for managers', async () => {
    renderApp({ path: '/projects', replies: shellReplies('developer') })
    await page('Projects & apps')
    await until(
      () => document.querySelector('.m-topbar__chips') != null,
      'the chips',
    )
    const chips = document.querySelector('.m-topbar__chips')!
    assert.deepEqual(
      texts(chips.querySelectorAll('.m-status')).map((t) => t.slice(1)),
      ['2 / 3 workers idle', 'Cluster healthy'],
    )
    assert.equal(chips.querySelector('a'), null)
    const compact = document.querySelector('.m-topbar__cluster')!
    assert.equal(
      compact.getAttribute('aria-label'),
      'Cluster healthy, 2 of 3 workers idle',
    )
    assert.equal(compact.textContent!.slice(1), '2 / 3 idle')
    cleanup()
    renderApp({
      path: '/projects',
      replies: shellReplies('manager', 'master', {
        '/api/v2/status': {
          node: 'master',
          cluster: { idle: 0, total: 0, healthy: false },
          banners: [],
        },
      }),
    })
    await until(
      () => document.querySelector('.m-topbar__chips a') != null,
      'the linked chip',
    )
    assert.equal(
      document.querySelector('.m-topbar__chips a')!.getAttribute('href'),
      '/nodes',
    )
    assert.equal(
      document.querySelector('.m-topbar__cluster')!.getAttribute('aria-label'),
      'Cluster degraded, no workers',
    )
    assert.equal(workersStatus({ idle: 0, total: 2, healthy: true }), 'busy')
    assert.equal(
      workersLabel({ idle: 1, total: 2, healthy: true }, true),
      '1 / 2 idle',
    )
  })

  it('shows no cluster chips to a tester', async () => {
    renderApp({ path: '/apps', replies: shellReplies('tester') })
    await page('Install apps')
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)))
    assert.equal(document.querySelector('.m-topbar__chips'), null)
  })

  it('shows the narrow back chevron named by the parent crumb, and the title once the h1 scrolls under the bar', async () => {
    renderApp({
      path: '/projects/fixture/masonfile',
      replies: shellReplies('admin', 'master', {
        '/api/v2/projects/fixture/overview': overviewFixture(),
      }),
    })
    await page('Fixture')
    // The page sets the chevron in an effect, after its heading renders.
    const back = await screen.findByRole('link', { name: 'Back to Fixture' })
    assert.equal(back.getAttribute('href'), '/projects/fixture')
    const bar = document.querySelector('.m-topbar')!
    const title = bar.querySelector('.m-topbar__title')!
    assert.equal(title.textContent, 'Fixture · Masonfile')
    assert.equal(bar.getAttribute('data-scrolled'), null)
    assert.equal(title.getAttribute('aria-hidden'), 'true')
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 200 })
    try {
      await act(async () => window.dispatchEvent(new window.Event('scroll')))
      assert.equal(bar.getAttribute('data-scrolled'), '')
      assert.equal(title.getAttribute('aria-hidden'), 'false')
    } finally {
      Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 })
    }
    cleanup()
    renderApp({ path: '/nodes' })
    await page('Nodes')
    assert.equal(screen.queryByRole('link', { name: /^Back to/ }), null)
  })
})

describe('Banners from the node’s status', () => {
  const status = (fields: Partial<StatusInfo>): StatusInfo => ({
    ...masterStatus,
    ...fields,
  })

  it('stacks the master unreachable banner first, then the backup reminder, collapsing test endpoints into +1 more', async () => {
    // Noon: 14 minutes ago is the same day.
    const restoreClock = setClock(new Date(2026, 11, 7, 12, 0))
    try {
      const app = renderApp({
        node: nodeInfo('host'),
        path: '/projects',
        replies: shellReplies('developer', 'host', {
          '/api/v2/status': {
            node: 'host',
            link: {
              online: false,
              lastContact: Date.now() - 14 * 60_000,
              maintenance: false,
            },
            banners: [
              { kind: 'testEndpoints', text: 'Test endpoints are on.' },
              {
                kind: 'backup',
                text: 'This master is not backed up',
                href: '/backups',
              },
              {
                kind: 'offline',
                text: 'You are seeing the last synced builds.',
              },
            ],
          },
        }),
      })
      await page('Projects & apps')
      await until(
        () => document.querySelector('.m-banners') != null,
        'the banners',
      )
      const titles = (): string[] =>
        texts(document.querySelectorAll('.m-banner__title'))
      assert.deepEqual(titles(), [
        'The master is unreachable Read-only',
        'This master is not backed up',
      ])
      const offline = document.querySelector<HTMLElement>(
        '.m-banner[role="status"]',
      )!
      assert.match(
        offline.textContent!,
        /You are seeing the last synced builds\. Runs, approvals and account changes need the master\./,
      )
      assert.match(
        offline.querySelector('.m-banner__meta')!.textContent!,
        /^Last reached Today \d{4} .+ · 14m ago$/,
      )
      assert.equal(
        screen.getByRole('link', { name: 'Open Backups' }).getAttribute('href'),
        '/backups',
      )
      await act(async () =>
        screen.getByRole('button', { name: '+1 more notice' }).click(),
      )
      assert.deepEqual(titles().slice(2), ['Test endpoints are on.'])
      const before = app.node.requests.filter(
        (r) => r === 'GET /api/v2/status',
      ).length
      await act(async () =>
        screen.getByRole('button', { name: 'Retry' }).click(),
      )
      await until(
        () =>
          app.node.requests.filter((r) => r === 'GET /api/v2/status').length >
          before,
        'the retry',
      )
    } finally {
      restoreClock()
    }
  })

  it('grows in what the first status names under a page already drawn, and has it there at once on the next page', async () => {
    let answer = (): void => undefined
    const held = new Promise<void>((resolve) => {
      answer = resolve
    })
    const banners = [{ kind: 'backup' as const, text: 'Back up' }]
    renderApp({
      path: '/projects',
      replies: shellReplies('admin', 'master', {
        '/api/v2/status': async (): Promise<Response> => {
          await held
          return Response.json(status({ banners }))
        },
      }),
    })
    await page('Projects & apps')
    assert.equal(document.querySelector('.m-banners'), null)
    answer()
    /** The row that holds the notices, and the page's gap with them. */
    const row = (): HTMLElement =>
      document.querySelector<HTMLElement>('.m-page > .m-grow')!
    await until(() => row()?.dataset.open != null, 'the notices')
    assert.equal(row().dataset.still, undefined, 'it opens, from closed')
    assert(row().querySelector('.m-banner') != null)
    await act(async () => void where.navigate('/artifacts'))
    await page('Artifacts')
    assert.notEqual(row().dataset.open, undefined)
    assert.notEqual(row().dataset.still, undefined, 'there from the start')
  })

  it('draws the offline banner without a last contact, and the backup link to Backups by default', async () => {
    renderApp({
      path: '/projects',
      replies: shellReplies('admin', 'master', {
        '/api/v2/status': status({
          link: { online: false, maintenance: false },
          banners: [
            { kind: 'offline', text: 'Offline.' },
            { kind: 'backup', text: 'Back up' },
          ],
        }),
      }),
    })
    await until(
      () => document.querySelector('.m-banner') != null,
      'the banners',
    )
    assert.equal(document.querySelector('.m-banner__meta'), null)
    assert.equal(
      screen.getByRole('link', { name: 'Open Backups' }).getAttribute('href'),
      '/backups',
    )
  })

  it('raises a degraded cluster as a banner on narrow, and live updates unavailable with Reload', async () => {
    const restore = matchMedia(narrow)
    try {
      const app = renderApp({
        path: '/projects',
        replies: shellReplies('manager', 'master', {
          '/api/v2/status': status({
            cluster: { idle: 1, total: 3, healthy: false },
          }),
        }),
      })
      await page('Projects & apps')
      await until(
        () => document.querySelector('.m-banner') != null,
        'the cluster banner',
      )
      screen.getByText('The cluster is degraded')
      screen.getByText('Not every worker is connected: 1 of 3 idle.')
      assert.equal(
        within(document.querySelector('.m-banners')!)
          .getByRole('link', { name: 'Nodes' })
          .getAttribute('href'),
        '/nodes',
      )
      // The shell opens its socket once it has subscribed.
      await until(() => app.live.sockets.length > 0, 'the live socket')
      await act(async () => app.live.socket.drop(4000))
      await screen.findByText('Live updates are unavailable')
      within(document.querySelector('.m-banners')!).getByRole('button', {
        name: 'Reload',
      })
    } finally {
      restore()
    }
  })

  it('keeps the degraded banner without a Nodes link for a developer', async () => {
    const restore = matchMedia(narrow)
    try {
      renderApp({
        path: '/projects',
        replies: shellReplies('developer', 'master', {
          '/api/v2/status': status({
            cluster: { idle: 1, total: 3, healthy: false },
          }),
        }),
      })
      await until(
        () => document.querySelector('.m-banner') != null,
        'the cluster banner',
      )
      assert.equal(
        within(document.querySelector('.m-banner')!).queryByRole('link'),
        null,
      )
    } finally {
      restore()
    }
  })

  it('follows the live status: a host past its grace window shows maintenance', async () => {
    const app = renderApp({
      node: nodeInfo('host'),
      path: '/projects',
      replies: shellReplies('developer', 'host'),
    })
    await page('Projects & apps')
    // The shell opens its socket once it has subscribed.
    await until(() => app.live.sockets.length > 0, 'the live socket')
    await act(async () => app.live.socket.accept())
    await act(async () =>
      app.live.socket.frame({
        key: 'shell-status',
        event: 'status',
        data: {
          node: 'host',
          link: { online: false, maintenance: true },
          banners: [],
        },
      }),
    )
    await page('Maintenance')
  })
})

describe('Notifications', () => {
  it('counts what needs the viewer on the bell, and lists approvals and notices in a popover', async () => {
    renderApp({
      path: '/projects',
      replies: shellReplies('manager', 'master', {
        '/api/v2/notifications': [
          {
            kind: 'approval',
            text: 'fixture Run 7 (master) waits for your approval at ship',
            href: '/runs/r7',
          },
          { kind: 'notice', text: 'This master is not backed up' },
        ],
      }),
    })
    const bell = await screen.findByRole('button', {
      name: 'Notifications, 2 need you',
    })
    assert.equal(bell.querySelector('.m-badge')!.textContent, '2')
    await act(async () => bell.click())
    const popover = screen.getByRole('dialog', { name: 'Notifications' })
    within(popover).getByRole('img', { name: '2 need you' })
    const approval = within(popover).getByRole('link', {
      name: /waits for your approval/,
    })
    assert.equal(approval.getAttribute('href'), '/runs/r7')
    assert.match(approval.textContent!, /^.Approve/)
    assert.match(
      within(popover)
        .getByText('This master is not backed up')
        .closest('.m-list__row')!.textContent!,
      /Notice/,
    )
    await act(async () => approval.click())
    await page(/^Run( unavailable)?$/)
    assert.equal(where.path, '/runs/r7')
  })

  it('says Nothing needs you, reloads on open and on each live status', async () => {
    const app = renderApp({ path: '/projects' })
    const bell = await screen.findByRole('button', {
      name: 'Notifications, nothing needs you',
    })
    const reads = (): number =>
      app.node.requests.filter((r) => r === 'GET /api/v2/notifications').length
    await until(() => reads() >= 1, 'the first read')
    const first = reads()
    await act(async () => bell.click())
    await until(() => reads() > first, 'the read on open')
    within(screen.getByRole('dialog', { name: 'Notifications' })).getByText(
      'Nothing needs you.',
    )
    app.node.set('/api/v2/notifications', [
      { kind: 'approval', text: 'Run 9 waits', href: '/runs/9' },
    ])
    // The shell opens its socket once it has subscribed.
    await until(() => app.live.sockets.length > 0, 'the live socket')
    await act(async () => app.live.socket.accept())
    await act(async () =>
      app.live.socket.frame({
        key: 'shell-status',
        event: 'status',
        data: masterStatus,
      }),
    )
    await screen.findByRole('button', { name: 'Notifications, 1 needs you' })
    await act(async () => bell.click())
    assert.equal(screen.queryByRole('dialog', { name: 'Notifications' }), null)
    assert.equal(notificationsName(3), 'Notifications, 3 need you')
  })

  it('says why the list failed, and shows its loading shape first', async () => {
    let answer: (response: Response) => void = () => undefined
    renderApp({
      path: '/projects',
      replies: shellReplies('admin', 'master', {
        '/api/v2/notifications': () =>
          new Promise<Response>((resolve) => (answer = resolve)),
      }),
    })
    const bell = await screen.findByRole('button', { name: /^Notifications/ })
    await act(async () => bell.click())
    within(screen.getByRole('dialog', { name: 'Notifications' })).getByRole(
      'status',
      { name: 'Loading notifications' },
    )
    await act(async () =>
      answer(new Response('{"error":"The master is busy"}', { status: 503 })),
    )
    await screen.findByText('The master is busy')
  })

  const NOTICES = '/api/v2/notifications'
  const budgetLine = (dollars: string, percent: number): unknown => ({
    kind: 'notice',
    text: `Cloud spend this month is $${dollars} of the $100 budget, past ${percent}%; at this rate it is spent on 2026-12-19 (UTC)`,
  })
  const SPENT = {
    kind: 'notice',
    text: 'The monthly cloud budget of $100 is spent. It resets on 2027-01-01 at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget',
  }
  const APPROVAL = { kind: 'approval', text: 'Run 9 waits', href: '/runs/9' }
  /** The bell on a page with a live socket, and a way to change what it reads. */
  const withBell = async (
    first: unknown,
  ): Promise<{
    bell: HTMLElement
    change: (answer: unknown) => Promise<void>
  }> => {
    const app = renderApp({
      path: '/projects',
      replies: shellReplies('admin', 'master', { [NOTICES]: first }),
    })
    const bell = await screen.findByRole('button', { name: /^Notifications/ })
    await until(() => app.live.sockets.length > 0, 'the live socket')
    await act(async () => app.live.socket.accept())
    let level = 0
    return {
      bell,
      change: async (answer): Promise<void> => {
        app.node.set(NOTICES, answer)
        const reads = (): number =>
          app.node.requests.filter((r) => r === `GET ${NOTICES}`).length
        const before = reads()
        await act(async () =>
          app.live.socket.frame({
            key: 'shell-status',
            event: 'status',
            data: { ...masterStatus, cloudBudget: [80, 95][level++ % 2] },
          }),
        )
        await until(() => reads() > before, 'the bell read again')
      },
    }
  }

  it('U3 keeps the badge drawn from none to one to none, with its last number while it leaves, and the title’s count too', async () => {
    const { bell, change } = await withBell([])
    const badge = bell.querySelector('.m-badge')!
    const shown = (): boolean => bell.hasAttribute('data-on')
    assert(bell.matches('.m-iconbadge.m-iconbadge--live'))
    assert.equal(shown(), false)
    await act(async () => bell.click())
    const popover = screen.getByRole('dialog', { name: 'Notifications' })
    const count = popover.querySelector('.m-popover__head .m-badge')!
    const holder = count.closest('.m-iconbadge--live')!
    assert.equal(count.getAttribute('aria-hidden'), 'true')
    assert.equal(within(popover).queryByRole('img'), null)
    await change([budgetLine('85.00', 80), APPROVAL])
    await until(shown, 'the badge in')
    assert.equal(badge.textContent, '2')
    assert(holder.hasAttribute('data-on'))
    assert.equal(
      within(popover).getByRole('img', { name: '2 need you' }),
      count,
    )
    await change([])
    await until(() => !shown(), 'the badge out')
    assert.equal(bell.querySelector('.m-badge'), badge)
    assert.equal(badge.textContent, '2')
    assert.equal(popover.querySelector('.m-popover__head .m-badge'), count)
    assert.equal(holder.hasAttribute('data-on'), false)
    assert.equal(count.getAttribute('aria-hidden'), 'true')
    assert.equal(bell.getAttribute('aria-label'), notificationsName(0))
  })

  it('U3 an open panel’s line keeps its row as its threshold changes; one that arrives opens, and one that goes leaves through its Reveal', async () => {
    const { bell, change } = await withBell([APPROVAL, budgetLine('85.00', 80)])
    await act(async () => bell.click())
    const list = screen.getByRole('dialog').querySelector('.m-list')!
    const row = (words: RegExp): HTMLElement | undefined =>
      [...list.querySelectorAll('li')].find((li) => words.test(li.textContent))
    const reveal = (li: HTMLElement): HTMLElement =>
      li.firstElementChild as HTMLElement
    const line = row(/past 80%/)!
    for (const li of list.querySelectorAll('li'))
      assert(reveal(li).matches('.m-grow.m-grow--reach[data-open]'))
    const swap = line.querySelector('.m-list__main > .m-resize > .m-swap')!
    await change([APPROVAL, budgetLine('96.00', 95)])
    await until(() => row(/past 95%/) != null, 'the 95% line')
    assert.equal(row(/past 95%/), line, 'the same row')
    assert.notEqual(
      line.querySelector('.m-list__main > .m-resize > .m-swap'),
      swap,
      'its text swapped',
    )
    // The "spent" line is another: it grows in as the 95% line collapses.
    reveal(line).style.transitionDuration = '220ms'
    await change([APPROVAL, SPENT])
    await until(() => row(/is spent\. /) != null, 'the spent line')
    assert(reveal(line).hasAttribute('data-leaving'))
    assert.match(line.textContent, /past 95%/)
    const spent = row(/is spent\. /)!
    await until(() => reveal(spent).hasAttribute('data-open'), 'it opened')
    fireEvent.transitionEnd(reveal(line), {
      propertyName: 'grid-template-rows',
    })
    await until(() => !line.isConnected, 'the 95% line gone')
    assert.equal(list.querySelectorAll('li').length, 2)
  })

  it('U3 the panel’s body swaps as one between its loading shape, an error, nothing and the list', async () => {
    let answer: (response: Response) => void = () => undefined
    const { bell, change } = await withBell(
      () => new Promise<Response>((resolve) => (answer = resolve)),
    )
    await act(async () => bell.click())
    const popover = screen.getByRole('dialog', { name: 'Notifications' })
    const body = (): Element =>
      popover.querySelector(':scope > .m-resize > .m-swap:not([data-ghost])')!
    const seen = [body()]
    const next = async (words: string): Promise<void> => {
      await within(popover).findByText(words)
      assert(!seen.includes(body()), `${words}: a new body`)
      seen.push(body())
    }
    await act(async () =>
      answer(new Response('{"error":"The master is busy"}', { status: 503 })),
    )
    await next('The master is busy')
    await change([])
    await next('Nothing needs you.')
    await change([APPROVAL])
    await next('Run 9 waits')
    await change([APPROVAL, SPENT])
    await within(popover).findByText(SPENT.text)
    assert.equal(body(), seen.at(-1), 'the list stays as its rows change')
  })

  it('U3 keys a row by its run, else by its text up to the first ; without its figures, and by its place among equals', () => {
    const keys = (...items: unknown[]): string[] =>
      keyedItems(items as Parameters<typeof keyedItems>[0]).map(
        ({ key }) => key,
      )
    const [at80] = keys(budgetLine('85.00', 80))
    assert.deepEqual(keys(budgetLine('1096.5', 95)), [at80])
    assert.notEqual(keys(SPENT)[0], at80)
    assert.deepEqual(keys(APPROVAL, { ...APPROVAL, text: 'Another stage' }), [
      '/runs/9\n0',
      '/runs/9\n1',
    ])
    const two = keys(budgetLine('1', 50), budgetLine('2', 50))
    assert.equal(new Set(two).size, 2)
  })
})

describe('The account menu', () => {
  beforeEach(() => localStorage.clear())

  it('names the viewer, role and node, opens Your account, and switches Appearance at once and for later', async () => {
    const app = renderApp({ path: '/projects', replies: shellReplies('admin') })
    await page('Projects & apps')
    const avatar = screen.getByRole('button', { name: 'Your account' })
    assert.equal(avatar.textContent, 'P')
    await act(async () => avatar.click())
    const menu = screen.getByRole('menu', { name: 'Account' })
    assert.match(menu.textContent!, /Paul Puey/)
    assert.match(menu.textContent!, /Admin · Mason Master/)
    const choices = (): string[] =>
      within(screen.getByRole('menu'))
        .getAllByRole('menuitemradio')
        .map(
          (item) =>
            `${item.textContent!.replace(/[-]/g, '')}:${item.getAttribute('aria-checked')}`,
        )
    assert.deepEqual(choices(), [
      'Dark:true',
      'Light:false',
      'Match system:false',
    ])
    await act(async () =>
      within(menu).getByRole('menuitemradio', { name: 'Light' }).click(),
    )
    assert.equal(document.documentElement.dataset.theme, 'light')
    assert.equal(localStorage.getItem(APPEARANCE_KEY), 'light')
    await act(async () => avatar.click())
    assert.deepEqual(choices(), [
      'Dark:false',
      'Light:true',
      'Match system:false',
    ])
    await act(async () =>
      within(screen.getByRole('menu'))
        .getByRole('menuitemradio', { name: 'Match system' })
        .click(),
    )
    assert.equal(localStorage.getItem(APPEARANCE_KEY), 'system')
    assert.equal(document.documentElement.dataset.theme, 'dark')
    await act(async () => avatar.click())
    // Your account hashes passwords: it is entered by a full load.
    await act(async () =>
      within(screen.getByRole('menu'))
        .getByRole('menuitem', { name: 'Your account' })
        .click(),
    )
    assert.deepEqual(app.left, ['/account'])
  })

  it('signs out: ends the session, then leaves for the node’s sign-in with a full load', async () => {
    const app = renderApp({
      node: nodeInfo('host'),
      path: '/projects',
      replies: shellReplies('developer', 'host', {
        'DELETE /api/v2/session': null,
      }),
    })
    await page('Projects & apps')
    await act(async () =>
      screen.getByRole('button', { name: 'Your account' }).click(),
    )
    screen.getByText(/Developer · Mason Host/)
    await act(async () =>
      screen.getByRole('menuitem', { name: 'Sign out' }).click(),
    )
    await until(() => app.left.length > 0, 'the sign-out')
    assert(app.node.requests.includes('DELETE /api/v2/session'))
    assert.deepEqual(app.left, ['/auth/login?signed_out=1'])
  })

  it('U17 signs out from the menu after ending this browser’s pop-ups', async () => {
    const browser = new FakePushBrowser().install()
    try {
      const master = new FakePushMaster()
      const app = renderApp({
        path: '/projects',
        replies: shellReplies('admin', 'master', {
          ...master.replies,
          'DELETE /api/v2/session': () => {
            browser.calls.push('sign out')
            return Response.json(null)
          },
        }),
      })
      await page('Projects & apps')
      browser.subscription = browser.subscribed(KEY)
      localStorage.setItem(PUSH_STORE, '{"accountId":1,"publicKey":"k"}')
      await act(async () =>
        screen.getByRole('button', { name: 'Your account' }).click(),
      )
      await act(async () =>
        screen.getByRole('menuitem', { name: 'Sign out' }).click(),
      )
      await until(() => app.left.length > 0, 'the sign-out')
      assert.deepEqual(browser.calls, ['unsubscribe', 'sign out'])
      assert.equal(localStorage.getItem(PUSH_STORE), null)
      assert.deepEqual(app.left, ['/sign-in?signed_out=1'])
    } finally {
      browser.restore()
    }
  })

  it('still leaves when the node cannot end the session', async () => {
    const app = renderApp({
      path: '/projects',
      replies: shellReplies('admin', 'master', {
        'DELETE /api/v2/session': { status: 503 },
      }),
    })
    await page('Projects & apps')
    await act(async () =>
      screen.getByRole('button', { name: 'Your account' }).click(),
    )
    await act(async () =>
      screen.getByRole('menuitem', { name: 'Sign out' }).click(),
    )
    await until(() => app.left.length > 0, 'the sign-out')
    assert.deepEqual(app.left, ['/sign-in?signed_out=1'])
  })

  it('carries the cluster’s health on narrow, as an action sheet', async () => {
    const restore = matchMedia(narrow)
    try {
      renderApp({ path: '/projects', replies: shellReplies('admin') })
      await page('Projects & apps')
      await until(
        () => document.querySelector('.m-topbar__chips') != null,
        'the status',
      )
      await act(async () =>
        screen.getByRole('button', { name: 'Your account' }).click(),
      )
      const sheet = screen.getByRole('dialog', { name: 'Account' })
      assert.match(sheet.textContent!, /Cluster healthy · 2 \/ 3 workers idle/)
      await act(async () =>
        within(sheet).getByRole('button', { name: 'Close' }).click(),
      )
    } finally {
      restore()
    }
    cleanup()
    const again = matchMedia(narrow)
    try {
      renderApp({
        path: '/projects',
        replies: shellReplies('admin', 'master', {
          '/api/v2/status': {
            ...masterStatus,
            cluster: { idle: 0, total: 2, healthy: false },
          },
        }),
      })
      await page('Projects & apps')
      await until(
        () => document.querySelector('.m-banner') != null,
        'the status',
      )
      await act(async () =>
        screen.getByRole('button', { name: 'Your account' }).click(),
      )
      assert.match(
        screen.getByRole('dialog', { name: 'Account' }).textContent!,
        /Cluster degraded · 0 \/ 2 workers idle/,
      )
    } finally {
      again()
    }
  })
})

describe('The ⌘K palette', () => {
  const results = [
    {
      kind: 'project',
      label: 'Fixture',
      detail: 'fixture',
      href: '/projects/fixture',
    },
    {
      kind: 'app',
      label: 'com.example.alpha',
      detail: 'Alpha · fixture',
      href: '/projects/fixture/apps/com.example.alpha',
    },
    {
      kind: 'run',
      label: 'fixture Run 18',
      detail: 'master · succeeded',
      href: '/runs/r18',
    },
    {
      kind: 'commit',
      label: '18e2a7c9',
      detail: 'fixture · master · Bump',
      href: '/runs/r18',
    },
    {
      kind: 'branch',
      label: 'release/4.18',
      detail: 'fixture',
      href: '/projects/fixture/runs?branch=release%2F4.18',
    },
    {
      kind: 'run',
      label: 'fixture Run 181',
      detail: 'develop · failed',
      href: '/runs/r181',
    },
  ]
  const open = async (
    key: Partial<KeyboardEventInit> = { metaKey: true },
  ): Promise<HTMLInputElement> => {
    await act(async () => fireEvent.keyDown(document, { key: 'k', ...key }))
    // The palette may draw a tick after the key press.
    return (await screen.findByRole('combobox', {
      name: 'Search projects, app IDs, runs, commits and branches',
    })) as HTMLInputElement
  }
  const type = async (input: HTMLInputElement, text: string): Promise<void> => {
    await act(async () => fireEvent.change(input, { target: { value: text } }))
  }

  it('opens on ⌘K or Ctrl K into its field, says what it finds, and closes on Esc back where focus was', async () => {
    renderApp({ path: '/projects' })
    const heading = await page('Projects & apps')
    heading.focus()
    await act(async () =>
      fireEvent.keyDown(document, { key: 'k', metaKey: true, shiftKey: true }),
    )
    assert.equal(screen.queryByRole('combobox'), null)
    const input = await open()
    assert.equal(document.activeElement, input)
    const dialog = screen.getByRole('dialog', { name: 'Search' })
    assert.match(
      dialog.textContent!,
      /Type to search projects, app IDs, runs, commits and branches\./,
    )
    await act(async () => fireEvent.keyDown(input, { key: 'Escape' }))
    assert.equal(screen.queryByRole('dialog', { name: 'Search' }), null)
    assert.equal(document.activeElement, heading)
    await open({ ctrlKey: true, key: 'K' })
    assert.equal(
      opensPalette(
        new window.KeyboardEvent('keydown', {
          key: 'k',
          ctrlKey: true,
          altKey: true,
        }),
      ),
      false,
    )
  })

  it('answers ⌘K from the moment the shell draws the page', async () => {
    // The key is pressed as the page's h1 is inserted, before React runs any
    // later work: a shell that listened only after drawing would miss it.
    let pressed = false
    const observer = new MutationObserver(() => {
      const h1 = document.querySelector('h1')
      if (pressed || h1?.textContent !== 'Projects & apps') return
      pressed = true
      fireEvent.keyDown(document, { key: 'k', metaKey: true })
    })
    observer.observe(document.body, { childList: true, subtree: true })
    try {
      renderApp({ path: '/projects' })
      await page('Projects & apps')
    } finally {
      observer.disconnect()
    }
    assert(pressed)
    await screen.findByRole('combobox', {
      name: 'Search projects, app IDs, runs, commits and branches',
    })
  })

  it('groups the five kinds, moves with ↑ and ↓ (wrapping), and opens the selected one on Enter', async () => {
    const app = renderApp({
      path: '/projects',
      replies: shellReplies('admin', 'master', { '/api/v2/search': results }),
    })
    await page('Projects & apps')
    const input = await open()
    await type(input, '18')
    const listbox = await screen.findByRole('listbox', { name: 'Results' })
    assert(app.node.requests.includes('GET /api/v2/search?q=18'))
    assert.deepEqual(
      within(listbox)
        .getAllByRole('group')
        .map((group) => group.getAttribute('aria-label')),
      ['Runs', 'Commits', 'Branches', 'Projects', 'App IDs'],
    )
    const options = within(listbox).getAllByRole('option')
    assert.deepEqual(
      options.map(
        (option) => option.querySelector('.m-list__main > span')!.textContent,
      ),
      [
        'fixture Run 18',
        'fixture Run 181',
        '18e2a7c9',
        'release/4.18',
        'Fixture',
        'com.example.alpha',
      ],
    )
    assert.equal(options[0]!.querySelector('mark')!.textContent, '18')
    // The match is bold through the shared highlight (ui/highlight.tsx), on every kind.
    assert.equal(options[2]!.querySelector('mark')!.textContent, '18')
    assert.equal(options[3]!.querySelector('.m-t-mono mark')!.textContent, '18')
    assert.equal(options[0]!.getAttribute('aria-selected'), 'true')
    assert.equal(input.getAttribute('aria-activedescendant'), options[0]!.id)
    assert.equal(input.getAttribute('aria-expanded'), 'true')
    screen.getByText('6 results')
    await act(async () => fireEvent.keyDown(input, { key: 'ArrowDown' }))
    assert.equal(input.getAttribute('aria-activedescendant'), options[1]!.id)
    await act(async () => fireEvent.keyDown(input, { key: 'ArrowUp' }))
    await act(async () => fireEvent.keyDown(input, { key: 'ArrowUp' }))
    assert.equal(input.getAttribute('aria-activedescendant'), options[5]!.id)
    await act(async () => fireEvent.keyDown(input, { key: 'ArrowDown' }))
    await act(async () => fireEvent.keyDown(input, { key: 'ArrowDown' }))
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }))
    await page(/^Run( unavailable)?$/)
    assert.equal(where.path, '/runs/r181')
    assert.equal(screen.queryByRole('dialog', { name: 'Search' }), null)
  })

  it('leaves keys alone while an input method composes', async () => {
    renderApp({
      path: '/projects',
      replies: shellReplies('admin', 'master', { '/api/v2/search': results }),
    })
    await page('Projects & apps')
    const input = await open()
    await type(input, 'ラン')
    await screen.findByRole('listbox')
    await act(async () =>
      fireEvent.keyDown(input, { key: 'Enter', isComposing: true }),
    )
    await act(async () =>
      fireEvent.keyDown(input, { key: 'ArrowDown', keyCode: 229 }),
    )
    assert.equal(where.path, '/projects')
    assert.equal(
      input.getAttribute('aria-activedescendant'),
      screen.getAllByRole('option')[0]!.id,
    )
    screen.getByRole('dialog', { name: 'Search' })
  })

  it('says nothing matches, opens a result by pointer, and does nothing on Enter with no results', async () => {
    const app = renderApp({
      path: '/projects',
      replies: shellReplies('admin', 'master', { '/api/v2/search': [] }),
    })
    await page('Projects & apps')
    const input = await open()
    await type(input, 'zebra')
    await screen.findByText(
      'No projects, app IDs, runs, commits or branches match "zebra".',
      { selector: 'p' },
    )
    await act(async () => fireEvent.keyDown(input, { key: 'ArrowDown' }))
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }))
    await act(async () => fireEvent.keyDown(input, { key: 'Tab' }))
    assert.equal(input.getAttribute('aria-expanded'), 'false')
    app.node.set('/api/v2/search', results.slice(0, 1))
    await type(input, 'fix')
    const option = await screen.findByRole('option')
    screen.getByText('1 result')
    fireEvent.mouseMove(option)
    app.node.set('/api/v2/projects/fixture/overview', overviewFixture())
    await act(async () => option.click())
    await page('Fixture')
    assert.equal(where.path, '/projects/fixture')
  })

  it('says why a search failed and tries again, and clears when the field empties', async () => {
    let fail = true
    renderApp({
      path: '/projects',
      replies: shellReplies('admin', 'master', {
        '/api/v2/search': () =>
          fail
            ? new Response('{"error":"Search is busy"}', { status: 503 })
            : new Response(JSON.stringify(results.slice(2, 3))),
      }),
    })
    await page('Projects & apps')
    const input = await open()
    await type(input, '18')
    await screen.findByText('Search is busy')
    fail = false
    await act(async () =>
      screen.getByRole('button', { name: 'Try again' }).click(),
    )
    await screen.findByRole('option')
    await type(input, '')
    screen.getByText(/Type to search/)
  })

  it('shows Searching… while it waits, and opens from the search capsule and the tab bar’s search button', async () => {
    renderApp({
      path: '/projects',
      replies: shellReplies('admin', 'master', {
        '/api/v2/search': () => new Promise<Response>(() => undefined),
      }),
    })
    await page('Projects & apps')
    await act(async () =>
      screen
        .getByRole('button', { name: /Search projects, apps, runs, commits…/ })
        .click(),
    )
    const input = screen.getByRole('combobox') as HTMLInputElement
    await type(input, 'x')
    await screen.findByRole('status', { name: 'Searching' })
    await act(async () => fireEvent.keyDown(input, { key: 'Escape' }))
    await act(async () =>
      within(tabbar()).getByRole('button', { name: 'Search' }).click(),
    )
    screen.getByRole('combobox')
  })
})

describe('Pages in the shell', () => {
  it('moves focus to the new page’s h1 on every route change, titles the tab, and the skip link reaches the content', async () => {
    renderApp({ path: '/projects' })
    const first = await page('Projects & apps')
    assert.notEqual(document.activeElement, first)
    await until(
      () => document.title === 'Projects & apps · Mason',
      'the tab’s title',
    )
    await act(async () =>
      within(sidebar())
        .getByRole('link', { name: /Artifacts/ })
        .click(),
    )
    const next = await page('Artifacts')
    assert.equal(document.activeElement, next)
    await until(() => document.title === 'Artifacts · Mason', 'the new title')
    const skip = screen.getAllByRole('link', { name: 'Skip to content' })[0]!
    assert.equal(skip.className, 'm-skip')
    await act(async () => skip.click())
    assert.equal(document.activeElement, screen.getByRole('main'))
  })

  it('keeps a page’s place and focus when only its query changes, and starts a new page at its top', async () => {
    const scrolls: unknown[][] = []
    const original = window.scrollTo
    window.scrollTo = ((...args: unknown[]) => {
      scrolls.push(args)
    }) as typeof window.scrollTo
    const app = (platform: string): unknown => ({
      app: { id: 7, name: 'Alpha', slug: 'com.example.alpha' },
      platforms: ['android', 'ios'],
      branches: [],
      latest: {},
      platform,
    })
    try {
      renderApp({
        path: '/apps/7?platform=android',
        replies: shellReplies('admin', 'master', {
          '/api/v2/catalog/apps/7?platform=android': app('android'),
          '/api/v2/catalog/apps/7?platform=ios': app('ios'),
        }),
      })
      const title = await page('Alpha')
      const platforms = screen.getByRole('navigation', {
        name: 'Build platform',
      })
      // The first choice on a freshly loaded page, too: the same page. It
      // keeps the switch while it reads the choice, so the link keeps focus.
      const ios = within(platforms).getByRole('link', { name: /iOS/ })
      ios.focus()
      await act(async () => ios.click())
      await until(() => where.path === '/apps/7?platform=ios', 'iOS chosen')
      await until(
        () => ios.isConnected && ios.getAttribute('aria-current') === 'true',
        'the iOS answer on the same switch',
      )
      assert.deepEqual(scrolls, [])
      assert(document.activeElement === ios, 'focus stays on the choice')
      assert(document.activeElement !== title)
      // Another page starts at its top.
      await act(async () =>
        within(sidebar())
          .getByRole('link', { name: /Artifacts/ })
          .click(),
      )
      await page('Artifacts')
      assert.deepEqual(scrolls, [[0, 0]])
    } finally {
      window.scrollTo = original
    }
  })

  it('U8 starts a page at the element its address names, and keeps it there as the page grows until the viewer looks elsewhere', async () => {
    const calls: string[] = []
    const { scrollTo } = window
    window.scrollTo = (() => calls.push('top')) as typeof window.scrollTo
    const element = window.HTMLElement.prototype
    const own = Object.getOwnPropertyDescriptor(element, 'scrollIntoView')
    element.scrollIntoView = function (this: HTMLElement, options): void {
      if (this.id !== 'apple-session') return
      calls.push(this.id)
      assert.deepEqual(options, { block: 'start', behavior: 'instant' })
    }
    const elsewhere = async (path: string, title: string): Promise<void> => {
      await act(async () => void where.navigate(path))
      await page(title)
    }
    const grow = (): void =>
      triggerResize(document.getElementById('main')!, 900)
    try {
      renderApp({
        path: '/artifacts',
        replies: shellReplies('admin', 'master', settingsReplies()),
      })
      await until(
        () => document.getElementById('main') != null,
        'the first page',
      )
      const looks: Array<() => Event> = [
        (): Event => new window.Event('wheel', { bubbles: true }),
        (): Event => new window.Event('touchstart', { bubbles: true }),
        (): Event => new window.Event('pointerdown', { bubbles: true }),
        (): Event =>
          new window.KeyboardEvent('keydown', { key: 'a', bubbles: true }),
      ]
      for (const look of looks) {
        calls.length = 0
        await elsewhere('/settings#apple-session', 'Settings')
        assert.equal(calls[0], 'top')
        const landed = calls.length
        grow()
        assert.equal(calls.length, landed + 1)
        assert.equal(calls.at(-1), 'apple-session')
        document.body.dispatchEvent(look())
        grow()
        assert.equal(calls.length, landed + 1, look().type)
        await act(async () => void where.navigate('/artifacts'))
        await until(() => where.path === '/artifacts', 'the other page')
      }
      // Leaving the page lets go too, and a hash naming nothing stays at the top.
      await elsewhere('/settings#apple-session', 'Settings')
      calls.length = 0
      await act(async () => void where.navigate('/artifacts'))
      await until(() => where.path === '/artifacts', 'the other page')
      assert.deepEqual(calls, ['top'])
      grow()
      assert.deepEqual(calls, ['top'])
      await elsewhere('/settings#nothing-here', 'Settings')
      grow()
      assert.deepEqual(calls, ['top', 'top'])
    } finally {
      window.scrollTo = scrollTo
      if (own == null)
        delete (element as { scrollIntoView?: unknown }).scrollIntoView
      else Object.defineProperty(element, 'scrollIntoView', own)
    }
  })

  it('U8 a scroll by any other means lets go of the element the address names; its own and the browser’s do not', async () => {
    const calls: string[] = []
    const { scrollTo } = window
    window.scrollTo = (() => undefined) as typeof window.scrollTo
    const element = window.HTMLElement.prototype
    const own = Object.getOwnPropertyDescriptor(element, 'scrollIntoView')
    const ownRect = element.getBoundingClientRect
    /** How far the window is scrolled, how far down the element is, and the page's height. */
    let [scroll, place, height] = [0, 500, 2000]
    element.scrollIntoView = function (this: HTMLElement): void {
      if (this.id !== 'apple-session') return
      calls.push(this.id)
      scroll = place
    }
    element.getBoundingClientRect = function (this: HTMLElement): DOMRect {
      if (this.id === 'main') return { top: 0, height } as DOMRect
      if (this.id === 'apple-session')
        return { top: place - scroll, height: 100 } as DOMRect
      return ownRect.call(this)
    }
    Object.defineProperty(window, 'scrollY', {
      configurable: true,
      get: () => scroll,
    })
    const scrolled = (): void =>
      void document.dispatchEvent(new window.Event('scroll'))
    const grow = (): void =>
      triggerResize(document.getElementById('main')!, height)
    try {
      renderApp({
        path: '/settings#apple-session',
        replies: shellReplies('admin', 'master', settingsReplies()),
      })
      await page('Settings')
      // An effect after the page's first draw, which may run in a later task.
      await until(() => calls.length > 0, 'the page at the element')
      grow()
      let held = calls.length
      const holds = (what: string): void => {
        scrolled()
        grow()
        assert.equal(calls.length, ++held, what)
      }
      holds('its own scroll')
      place += 300
      scroll += 300
      holds('the browser’s, keeping the element where it was')
      place += 200
      height += 200
      scroll += 50
      holds('one as the page grows, which is about to show the element again')
      place += 40
      holds('the page laid out anew, with no scroll')
      scroll -= 400
      scrolled()
      grow()
      assert.equal(calls.length, held, 'the viewer’s')
    } finally {
      window.scrollTo = scrollTo
      element.getBoundingClientRect = ownRect
      delete (window as { scrollY?: unknown }).scrollY
      if (own == null)
        delete (element as { scrollIntoView?: unknown }).scrollIntoView
      else Object.defineProperty(element, 'scrollIntoView', own)
    }
  })

  it('U8 opens the app at the element its address names, and holds it there, taking no focus', async () => {
    const calls: string[] = []
    const { scrollTo } = window
    window.scrollTo = (() => calls.push('top')) as typeof window.scrollTo
    const element = window.HTMLElement.prototype
    const own = Object.getOwnPropertyDescriptor(element, 'scrollIntoView')
    element.scrollIntoView = function (this: HTMLElement): void {
      calls.push(this.id)
    }
    const grow = (): void =>
      triggerResize(document.getElementById('main')!, 900)
    try {
      renderApp({
        path: '/settings#nodeTypes',
        replies: shellReplies('admin', 'master', settingsReplies()),
      })
      const title = await page('Settings')
      // An effect after the page's first draw, which may run in a later task.
      await until(() => calls.length > 0, 'the page at the element')
      const opened = calls.length
      grow()
      assert(calls.length > opened, 'shown again as the page grows')
      assert(calls.every((call) => call === 'nodeTypes'))
      assert.notEqual(document.activeElement, title)
      const held = calls.length
      document.body.dispatchEvent(new window.Event('wheel', { bubbles: true }))
      grow()
      assert.equal(calls.length, held)
      // Without one it stays where the browser put it.
      cleanup()
      calls.length = 0
      renderApp({
        path: '/settings',
        replies: shellReplies('admin', 'master', settingsReplies()),
      })
      await page('Settings')
      grow()
      assert.deepEqual(calls, [])
    } finally {
      window.scrollTo = scrollTo
      if (own == null)
        delete (element as { scrollIntoView?: unknown }).scrollIntoView
      else Object.defineProperty(element, 'scrollIntoView', own)
    }
  })

  it('draws a catalog page with breadcrumbs from the node’s pill, the platform kept in each', async () => {
    renderApp({
      path: '/apps/7?platform=android',
      replies: shellReplies('admin', 'master', {
        '/api/v2/catalog/apps/7?platform=android': {
          app: { id: 7, name: 'Alpha', slug: 'com.example.alpha' },
          platforms: ['android'],
          branches: [],
          latest: {},
        },
      }),
    })
    await page('Alpha')
    const crumbs = screen.getByRole('navigation', { name: 'Breadcrumb' })
    assert.deepEqual(
      within(crumbs)
        .getAllByRole('listitem')
        .map((item) => item.textContent!.replace(glyph('lan'), '')),
      ['Mason Master', 'Install apps', 'Alpha'],
    )
    assert.equal(
      within(crumbs)
        .getByRole('link', { name: /Mason Master/ })
        .getAttribute('href'),
      '/',
    )
    assert.equal(
      within(crumbs)
        .getByRole('link', { name: 'Install apps' })
        .getAttribute('href'),
      '/apps?platform=android',
    )
    assert.equal(
      within(crumbs).getByText('Alpha').getAttribute('aria-current'),
      'page',
    )
  })

  it('renders 403 inside the shell, naming who can open the page and the viewer’s role', async () => {
    renderApp({ path: '/backups', replies: shellReplies('developer') })
    await page('Backups')
    screen.getByRole('heading', {
      level: 2,
      name: 'Backups is for managers and administrators',
    })
    screen.getByText(
      'Your role is developer. Ask an administrator if you need access.',
    )
    screen.getByRole('button', { name: 'Go back' }).click()
    cleanup()
    renderApp({ path: '/runs/1', replies: shellReplies('tester') })
    await page(/^Run( unavailable)?$/)
    screen.getByRole('heading', {
      level: 2,
      name: 'Run is for developers, managers and administrators',
    })
  })

  it('renders 404 inside the shell, for unknown addresses and the master’s pages on the host', async () => {
    renderApp({ path: '/no-such-page' })
    await page('Not found')
    screen.getByRole('heading', { level: 2, name: 'There is no such page' })
    assert.equal(
      within(document.querySelector('.m-empty')!).getByRole('link', {
        name: 'Projects & apps',
      }).className,
      'm-btn m-btn--primary',
    )
    await act(async () =>
      within(document.querySelector('.m-empty')!)
        .getByRole('button', { name: 'Search' })
        .click(),
    )
    screen.getByRole('combobox')
    cleanup()
    renderApp({
      node: nodeInfo('host'),
      path: '/nodes',
      replies: shellReplies('admin', 'host'),
    })
    await page('Not found')
    cleanup()
    renderApp({
      node: nodeInfo('host'),
      path: '/projects/fixture/secrets',
      replies: shellReplies('admin', 'host'),
    })
    await page('Not found')
  })

  it('sends a 401 to the node’s sign-in with a full load, and offers to try again when the session cannot be read', async () => {
    const app = renderApp({
      path: '/projects',
      replies: {
        '/api/v2/session': { status: 401, body: { error: 'Sign in' } },
      },
    })
    await until(() => app.left.length > 0, 'the redirect')
    assert.deepEqual(app.left, ['/sign-in'])
    screen.getByRole('status', { name: 'Loading Mason' })
    cleanup()
    let up = false
    const again = renderApp({
      path: '/projects',
      replies: {
        ...shellReplies('admin'),
        '/api/v2/session': () =>
          up
            ? new Response(JSON.stringify(sessionFor('admin')))
            : new Response('{"error":"The master is restarting"}', {
                status: 503,
              }),
      },
    })
    await page('Mason could not be reached')
    screen.getByText('The master is restarting')
    up = true
    await act(async () =>
      screen.getByRole('button', { name: 'Try again' }).click(),
    )
    await page('Projects & apps')
    assert.equal(again.left.length, 0)
  })

  it('shows the signed-out pages in the bare shell, each node its own sign-in, and setup before anything on a fresh master', async () => {
    renderApp({ path: '/sign-in', replies: {} })
    await page('Sign in')
    assert(document.querySelector('.m-bare') != null)
    cleanup()
    renderApp({ node: nodeInfo('host'), path: '/auth/login', replies: {} })
    await page('Sign in')
    cleanup()
    renderApp({ node: nodeInfo('host'), path: '/auth/invite', replies: {} })
    await page('Choose your password')
    cleanup()
    renderApp({
      node: nodeInfo('master', { setupNeeded: true }),
      path: '/projects',
      replies: {},
    })
    await page('Set up this master')
  })
})

/** Keeps the harness type in use for readers of this file. */
export type { Harness }
