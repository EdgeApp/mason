import assert from 'node:assert/strict'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import type { JSX } from 'react'
import { MemoryRouter } from 'react-router'
import type { DashboardData, QueueEntry } from '../../../shared/api/index.js'
import {
  masterStatus,
  nodeInfo,
  renderApp,
  shellReplies,
  until,
  where,
  type Reply,
} from '../../test/render.js'
import { swaps } from '../../test/nodes.js'
import { gaugeTone } from '../../ui/StatTile.js'
import {
  dashboardPath,
  filterApps,
  QueuePanel,
  withQueued,
} from './Dashboard.js'
import { distinctKeys, movedKeys } from './rows.js'

afterEach(() => cleanup())

const NOW = Date.now()
const MINUTE = 60_000
const DAY = 86_400_000

/** Fixture's card: a webhook, a commit, two runs and two app IDs. */
const fixture = (): DashboardData['projects'][number] => ({
  id: 1,
  slug: 'fixture',
  name: 'Fixture',
  defaultBranch: 'master',
  repository: 'git@github.com:example/fixture.git',
  webhook: true,
  latest: {
    commit: 'ec24b917a3c1ec24b917a3c1ec24b917a3c1ec24',
    description: 'Fix player socket rehydration',
    // From when the fixture is made, so "5m ago" holds however long the
    // suite has run.
    at: Date.now() - 5 * MINUTE,
  },
  runs: [
    {
      id: 'run-182',
      branch: 'paul/offline',
      number: 182,
      status: 'running',
      workflow: 'build',
    },
    {
      id: 'run-181',
      branch: 'develop',
      number: 181,
      status: 'succeeded',
      workflow: 'build',
    },
  ],
  apps: [
    {
      id: 11,
      slug: 'com.example.alpha',
      name: 'Alpha',
      platforms: ['ios', 'android'],
      builds: Array.from({ length: 7 }, (_, n) => ({
        branch: n === 0 ? 'master' : `feature-${n}`,
        buildNumber: `2611080${n}`,
        at: NOW - (n + 1) * DAY,
        run: `build-run-${n}`,
        status: n === 0 ? 'running' : 'succeeded',
      })),
      branches: 9,
    },
    {
      id: 12,
      slug: 'com.example.beta',
      name: 'Beta',
      platforms: ['macos'],
      builds: [],
      branches: 0,
    },
  ],
})

/** Website: no webhook, no commit, no runs, no app IDs. */
const website = (): DashboardData['projects'][number] => ({
  id: 2,
  slug: 'website',
  name: 'Website',
  defaultBranch: null,
  webhook: false,
  runs: [],
  apps: [],
})

/** Tools: no app IDs, so its card shows its latest runs: five of them. */
const tools = (): DashboardData['projects'][number] => ({
  id: 3,
  slug: 'tools',
  name: 'Tools',
  defaultBranch: 'main',
  webhook: true,
  runs: [
    ['run-282', 'paul/offline', 282, 'running'],
    ['run-281', 'develop', 281, 'succeeded'],
    ['run-280', 'main', 280, 'failed'],
    ['run-279', 'main', 279, 'succeeded'],
    ['run-278', 'main', 278, 'succeeded'],
  ].map(([id, branch, number, status]) => ({
    id: id as string,
    branch: branch as string,
    number: number as number,
    status: status as string,
    workflow: 'build',
  })),
  apps: [],
})

const queued: QueueEntry[] = [
  {
    job: 'run-182',
    project: 'fixture',
    workflow: 'build',
    number: 182,
    branch: 'paul/offline',
    stage: 'build-ios',
    status: 'running',
    elapsed: 252_000,
    progress: 0.64,
  },
  {
    job: 'run-182',
    project: 'fixture',
    workflow: 'build',
    number: 182,
    branch: 'paul/offline',
    stage: 'build-android',
    status: 'queued',
  },
]

/** A dashboard answer: two projects, a queue, workers and builds. */
function answer(fields: Partial<DashboardData> = {}): DashboardData {
  return {
    tiles: {
      projects: 2,
      apps: 2,
      successRate: 0.923,
      finished: 37,
      storage: 312_800_000_000,
    },
    counts: { all: 2, ios: 1, android: 1, macos: 1, windows: 0, tvos: 0 },
    filter: {},
    projects: [fixture(), website(), tools()],
    queue: queued,
    builds: [
      {
        id: 7,
        app: 'Alpha',
        platform: 'ios',
        buildNumber: '26110803',
        version: '4.18.2',
        branch: 'master',
        at: NOW - DAY,
        size: 84_100_000,
        run: 'build-run-3',
      },
      {
        id: 6,
        app: 'Alpha',
        platform: 'android',
        buildNumber: '26110700',
        version: '4.18.1',
        branch: 'old',
        at: NOW - 9 * DAY,
        size: 52_000_000,
      },
    ],
    nodes: [
      { name: 'bern', status: 'idle', detail: 'macos-arm64 · 2 slots' },
      {
        name: 'NoMac: 7f3a9c',
        status: 'busy',
        detail: 'macos-arm64',
        run: 'run-182',
      },
    ],
    ...fields,
  }
}

const dashboardFor = (
  role: 'admin' | 'developer' | 'manager' = 'admin',
  node: 'master' | 'host' = 'master',
  reply: Reply = answer(),
  extra: Record<string, Reply> = {},
): ReturnType<typeof renderApp> =>
  renderApp({
    node: nodeInfo(node),
    path: '/projects',
    replies: shellReplies(role, node, {
      '/api/v2/dashboard': reply,
      ...extra,
    }),
  })

const page = async (): Promise<HTMLElement> =>
  await screen.findByRole('heading', { level: 1, name: 'Projects & apps' })
const loaded = async (): Promise<void> => {
  await page()
  await screen.findByRole('region', { name: 'Summary' })
}
const card = (name: string): HTMLElement =>
  screen.getByRole('heading', { level: 2, name }).closest('article')!
const panel = (name: string): HTMLElement =>
  screen.getByRole('region', { name })
const dashboardReads = (app: ReturnType<typeof renderApp>): string[] =>
  app.node.requests.filter((request) => request.includes('/api/v2/dashboard'))

describe('Projects & apps', () => {
  it('draws the four tiles: counts, the platform meter, the success gauge toned by threshold and storage', async () => {
    dashboardFor()
    await loaded()
    const tiles = screen.getByRole('region', { name: 'Summary' })
    const values = [...tiles.querySelectorAll('.m-t-metric')].map(
      (node) => node.textContent,
    )
    assert.deepEqual(values, ['2', '2', '92.3%', '312.8'])
    assert.match(tiles.textContent!, /fixture, website/)
    within(tiles).getByRole('img', { name: 'iOS 1, Android 1, macOS 1' })
    const gauge = within(tiles).getByRole('img', {
      name: '92.3 percent of finished runs succeeded',
    })
    assert(gauge.classList.contains('m-gauge--success'))
    assert.equal(gauge.style.getPropertyValue('--v'), '92.3')
    assert.match(tiles.textContent!, /37 runs in 30 days/)
    assert.equal(tiles.querySelector('.m-stat__unit')!.textContent, 'GB')
    assert.match(tiles.textContent!, /Builds and run artifacts/)
  })

  it('tones the gauge by threshold and says when no run finished', async () => {
    assert.equal(gaugeTone(100), 'success')
    assert.equal(gaugeTone(90), 'success')
    assert.equal(gaugeTone(89.9), 'warning')
    assert.equal(gaugeTone(70), 'warning')
    assert.equal(gaugeTone(69.9), 'danger')
    dashboardFor(
      'admin',
      'master',
      answer({
        tiles: {
          projects: 1,
          apps: 0,
          successRate: 0.5,
          finished: 1,
          storage: 0,
        },
        filter: { platform: 'ios' },
      }),
    )
    await loaded()
    const gauge = screen.getByRole('img', { name: /percent of finished/ })
    assert(gauge.classList.contains('m-gauge--danger'))
    assert.match(
      screen.getByRole('region', { name: 'Summary' }).textContent!,
      /1 run in 30 days/,
    )
    cleanup()
    dashboardFor(
      'admin',
      'master',
      answer({
        tiles: { projects: 0, apps: 0, finished: 0, storage: 512 },
        counts: { all: 0, ios: 0, android: 0, macos: 0, windows: 0, tvos: 0 },
        projects: [],
      }),
    )
    await loaded()
    const tiles = screen.getByRole('region', { name: 'Summary' })
    assert.equal(within(tiles).queryByRole('img'), null)
    assert.match(tiles.textContent!, /—/)
    assert.match(tiles.textContent!, /No finished runs in 30 days/)
    assert.equal(tiles.querySelector('.m-stat__unit')!.textContent, 'B')
  })

  it('presses the platform chosen at once and keeps the keyboard on it while the dashboard reads it', async () => {
    let release: () => void = () => undefined
    const ios = { ...(answer() as object), filter: { platform: 'ios' } }
    dashboardFor('admin', 'master', answer(), {
      '/api/v2/dashboard?platform=ios': async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return new Response(JSON.stringify(ios), { status: 200 })
      },
    })
    await loaded()
    const option = within(
      screen.getByRole('group', { name: 'Platform' }),
    ).getByRole('button', { name: 'iOS 1' })
    option.focus()
    await act(async () => option.click())
    await until(() => where.path === '/projects?platform=ios', 'iOS chosen')
    // Before the answer: the same pills, iOS pressed from the address (so a
    // dragged thumb stays where it was dropped), the projects inert.
    assert.equal(option.getAttribute('aria-pressed'), 'true')
    assert(document.activeElement === option, 'focus stays on the choice')
    assert(
      screen.getByRole('region', { name: 'Summary' }).closest('[inert]') !=
        null,
      'the old projects are inert',
    )
    await act(async () => release())
    await until(
      () =>
        screen.getByRole('region', { name: 'Summary' }).closest('[inert]') ==
        null,
      'the iOS answer',
    )
    assert(option.isConnected && document.activeElement === option)
  })

  it('presses All at once when the platform is cleared, while the dashboard reads it', async () => {
    let release: () => void = () => undefined
    const ios = { ...(answer() as object), filter: { platform: 'ios' } }
    const app = renderApp({
      node: nodeInfo('master'),
      path: '/projects?platform=ios',
      replies: shellReplies('admin', 'master', {
        '/api/v2/dashboard?platform=ios': ios,
        '/api/v2/dashboard': async () => {
          await new Promise<void>((resolve) => {
            release = resolve
          })
          return new Response(JSON.stringify(answer()), { status: 200 })
        },
      }),
    })
    await loaded()
    const pills = screen.getByRole('group', { name: 'Platform' })
    const all = within(pills).getByRole('button', { name: 'All 2' })
    assert.equal(
      within(pills).getByRole('button', { name: 'iOS 1' }).ariaPressed,
      'true',
    )
    await act(async () => all.click())
    await until(() => where.path === '/projects', 'All chosen')
    assert.equal(all.ariaPressed, 'true', 'All pressed before its answer')
    await act(async () => release())
    await until(
      () => dashboardReads(app).includes('GET /api/v2/dashboard'),
      'the read',
    )
    assert.equal(all.ariaPressed, 'true')
  })

  it('presses no pill for a platform the address names but the pills do not offer', async () => {
    renderApp({
      node: nodeInfo('master'),
      path: '/projects?platform=tvos',
      replies: shellReplies('admin', 'master', {
        '/api/v2/dashboard?platform=tvos': {
          ...(answer() as object),
          filter: { platform: 'tvos' },
        },
      }),
    })
    await loaded()
    const pills = screen.getByRole('group', { name: 'Platform' })
    assert.equal(
      within(pills)
        .getAllByRole('button')
        .filter((button) => button.ariaPressed === 'true').length,
      0,
    )
  })

  it('takes no focus later for a choice that changed nothing, or once the viewer has moved it', async () => {
    let release: () => void = () => undefined
    const ios = { ...(answer() as object), filter: { platform: 'ios' } }
    const app = dashboardFor('admin', 'master', answer(), {
      '/api/v2/dashboard?platform=ios': async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return new Response(JSON.stringify(ios), { status: 200 })
      },
    })
    await loaded()
    const pills = (): HTMLElement =>
      screen.getByRole('group', { name: 'Platform' })
    // All is pressed: choosing it again reloads nothing and sets nothing up.
    await act(async () =>
      within(pills()).getByRole('button', { name: 'All 2' }).click(),
    )
    const field = screen.getByRole('searchbox', { name: /Filter app IDs/ })
    field.focus()
    const reads = dashboardReads(app).length
    await act(async () => app.invalidations.invalidate('queue'))
    await until(() => dashboardReads(app).length > reads, 'the reread')
    await loaded()
    assert(document.activeElement === field, 'focus stays in the field')
    // A new choice whose answer is slow: focus moved meanwhile stays.
    await act(async () =>
      within(pills()).getByRole('button', { name: 'iOS 1' }).click(),
    )
    await until(() => where.path === '/projects?platform=ios', 'iOS chosen')
    const elsewhere = screen.getAllByRole('link', { name: /Artifacts/ })[0]!
    elsewhere.focus()
    await act(async () => release())
    await until(
      () =>
        within(pills()).getByRole('button', { name: 'iOS 1' }).ariaPressed ===
        'true',
      'the iOS answer',
    )
    assert(document.activeElement === elsewhere, 'focus was not taken back')
  })

  it('offers platform pills with counts for the platforms that have apps, and reads the dashboard for the pressed one', async () => {
    const app = dashboardFor()
    await loaded()
    const pills = screen.getByRole('group', { name: 'Platform' })
    assert.deepEqual(
      within(pills)
        .getAllByRole('button')
        .map((button) => button.textContent),
      ['All 2', 'iOS 1', 'Android 1', 'macOS 1'],
    )
    assert.equal(
      within(pills).getByRole('button', { name: 'All 2' }).ariaPressed,
      'true',
    )
    await act(async () =>
      within(pills).getByRole('button', { name: 'iOS 1' }).click(),
    )
    assert.equal(where.path, '/projects?platform=ios')
    await until(
      () => dashboardReads(app).includes('GET /api/v2/dashboard?platform=ios'),
      'the iOS read',
    )
    assert.equal(
      dashboardPath(new URLSearchParams('platform=ios&project=fixture')),
      '/api/v2/dashboard?project=fixture&platform=ios',
    )
    assert.equal(
      dashboardPath(new URLSearchParams('platform=&project=')),
      '/api/v2/dashboard',
    )
  })

  it('shows the project filter as a chip that clears it, keeping the platform', async () => {
    const app = renderApp({
      path: '/projects?project=fixture&platform=android',
      replies: shellReplies('admin', 'master', {
        '/api/v2/dashboard': answer({
          filter: { project: 'fixture', platform: 'android' },
          projects: [fixture()],
        }),
      }),
    })
    await loaded()
    assert(
      app.node.requests.includes(
        'GET /api/v2/dashboard?project=fixture&platform=android',
      ),
    )
    // Filtered, the Projects tile names none.
    assert.doesNotMatch(
      screen.getByRole('region', { name: 'Summary' }).textContent!,
      /fixture,/,
    )
    await act(async () =>
      screen
        .getByRole('button', { name: 'Show every project, not only fixture' })
        .click(),
    )
    assert.equal(where.path, '/projects?platform=android')
  })

  it('narrows the app IDs by the filter field, and says when nothing matches', async () => {
    dashboardFor()
    await loaded()
    const field = screen.getByRole('searchbox', { name: 'Filter app IDs' })
    fireEvent.change(field, { target: { value: 'BETA' } })
    assert.deepEqual(
      [...card('Fixture').querySelectorAll('.m-approw__id')].map(
        (node) => node.textContent,
      ),
      ['com.example.beta'],
    )
    assert(screen.queryByRole('heading', { name: 'Website' }) == null)
    // A project's name keeps all its app IDs.
    fireEvent.change(field, { target: { value: 'website' } })
    await screen.findByRole('heading', { name: 'Website' })
    assert(screen.queryByRole('heading', { name: 'Fixture' }) == null)
    fireEvent.change(field, { target: { value: 'nothing-like-it' } })
    await screen.findByRole('heading', { name: 'No projects match.' })
    screen.getByText('Clear the filter or choose another platform.')
    assert.equal(filterApps(fixture(), '  ')!.length, 2)
    assert.equal(filterApps(fixture(), 'alpha')!.length, 1)
    assert.equal(filterApps(fixture(), 'zzz'), undefined)
  })

  it('draws a project’s card: its link, default branch, repository, webhook, latest commit and app IDs with three stacked build chips and +N more', async () => {
    dashboardFor()
    await loaded()
    const fixtureCard = card('Fixture')
    const link = within(fixtureCard).getByRole('link', {
      name: 'Fixture Default branch master',
    })
    assert.equal(link.getAttribute('href'), '/projects/fixture')
    within(fixtureCard).getByText('git@github.com:example/fixture.git')
    within(fixtureCard).getByText('Webhook active')
    assert.equal(
      fixtureCard.querySelector('.m-commit__sha')!.textContent,
      'ec24b917',
    )
    within(fixtureCard).getByText('Fix player socket rehydration')
    within(fixtureCard).getByText('5m ago')
    assert.equal(
      within(fixtureCard)
        .getByRole('link', { name: 'Runs and builds' })
        .getAttribute('href'),
      '/projects/fixture/runs',
    )
    // A project with app IDs shows its runs in their rows, not as runs.
    assert.equal(within(fixtureCard).queryByText('Latest runs'), null)
    assert.equal(
      within(fixtureCard).queryByRole('link', { name: /, Run 18[12],/ }),
      null,
    )
    // App IDs: the count, each one's link, name and platforms.
    assert.match(
      fixtureCard.querySelector('.m-card__section')!.textContent!,
      /App IDs\s*2/,
    )
    const alpha = within(fixtureCard)
      .getByRole('link', { name: 'com.example.alpha' })
      .closest('li')!
    assert.equal(
      within(alpha)
        .getByRole('link', { name: 'com.example.alpha' })
        .getAttribute('href'),
      '/projects/fixture/apps/com.example.alpha',
    )
    within(alpha).getByText('Alpha')
    assert.deepEqual(
      [...alpha.querySelectorAll('.m-chip--platform')].map(
        (chip) => chip.textContent,
      ),
      ['iOS', 'Android'],
    )
    // Three builds stacked, then +N more beneath for the branches beyond them.
    const stack = alpha.querySelector('.m-runchips')!
    assert(stack.classList.contains('m-runchips--stack'))
    const builds = stack.querySelectorAll('a.m-runchip:not(.m-runchip--more)')
    assert.equal(builds.length, 3)
    const master = within(alpha).getByRole('link', {
      name: 'master, build 26110800, Running, 1d',
    })
    assert.equal(master.getAttribute('href'), '/runs/build-run-0')
    const more = within(alpha).getByRole('link', {
      name: '6 more branches of com.example.alpha',
    })
    assert.equal(more.textContent, '+6 more')
    assert(stack.lastElementChild!.contains(more))
    assert.equal(
      more.getAttribute('href'),
      '/projects/fixture/apps/com.example.alpha',
    )
    const beta = within(fixtureCard)
      .getByRole('link', { name: 'com.example.beta' })
      .closest('li')!
    within(beta).getByText('No builds yet')
  })

  it('shows a project with no app IDs its latest runs at the bottom: three stacked and +N more', async () => {
    dashboardFor()
    await loaded()
    const toolsCard = card('Tools')
    assert.equal(toolsCard.querySelector('.m-card__section'), null)
    assert.equal(within(toolsCard).queryByText(/App IDs/), null)
    within(toolsCard).getByText('Latest runs')
    assert.equal(
      within(toolsCard)
        .getByRole('link', { name: 'Runs and builds' })
        .getAttribute('href'),
      '/projects/tools/runs',
    )
    const stack = toolsCard.querySelector('.m-runchips')!
    assert(stack.classList.contains('m-runchips--stack'))
    assert.equal(toolsCard.lastElementChild!.contains(stack), true)
    const runs = [
      ...stack.querySelectorAll('a.m-runchip:not(.m-runchip--more)'),
    ]
    assert.deepEqual(
      runs.map((chip) => chip.getAttribute('aria-label')),
      [
        'paul/offline, Run 282, Running',
        'develop, Run 281, Succeeded',
        'main, Run 280, Failed',
      ],
    )
    assert.equal(runs[0]!.getAttribute('href'), '/runs/run-282')
    assert(runs[0]!.classList.contains('m-runchip--running'))
    const more = within(toolsCard).getByRole('link', {
      name: '2 more runs of Tools',
    })
    assert.equal(more.textContent, '+2 more')
    assert.equal(more.getAttribute('href'), '/projects/tools/runs')
    assert(stack.lastElementChild!.contains(more))
  })

  it('says what an empty project, a build without its run and an empty dashboard have', async () => {
    const lone = fixture()
    lone.apps = [
      {
        id: 13,
        slug: 'com.example.gamma',
        name: 'Gamma',
        platforms: [],
        builds: [{ branch: 'old', buildNumber: '7', at: NOW - 3 * DAY }],
        branches: 1,
      },
    ]
    lone.latest = { commit: 'abcdef1234', description: '', at: Date.now() }
    dashboardFor(
      'admin',
      'master',
      answer({ projects: [lone, website()], queue: [], nodes: [], builds: [] }),
    )
    await loaded()
    const empty = card('Website')
    within(empty).getByText('Webhook not set up')
    within(empty).getByText('No runs yet.')
    assert.equal(within(empty).queryByText(/App IDs/), null)
    assert.equal(empty.querySelector('.m-commit'), null)
    within(card('Fixture')).getByText('No description')
    // A build whose run is gone is a plain chip.
    within(card('Fixture')).getByRole('img', { name: 'old, build 7, 3d' })
    within(panel('Queue')).getByText('Nothing is running.')
    within(panel('Worker nodes')).getByText('No nodes are linked.')
    within(panel('Recent builds')).getByText('No builds yet.')
    cleanup()
    dashboardFor('admin', 'master', answer({ projects: [] }))
    await loaded()
    screen.getByRole('heading', { name: 'No projects match.' })
    assert.equal(
      screen.queryByText('Clear the filter or choose another platform.'),
      null,
    )
  })

  it('lists the queue with progress, the master’s workers and the latest builds in the aside, each opening its run', async () => {
    dashboardFor()
    await loaded()
    const queue = panel('Queue')
    assert.equal(queue.querySelector('.m-count')!.textContent, '1 running')
    within(queue).getByText('fixture · build-ios')
    assert.match(queue.textContent!, /Run 182 · paul\/offline\s· 4m 12s/)
    const bar = within(queue).getByRole('progressbar', {
      name: 'build-ios, about 64% of its usual time',
    })
    assert.equal(bar.getAttribute('aria-valuenow'), '64')
    within(queue).getByText('Queued')
    assert.equal(within(queue).getAllByRole('progressbar').length, 1)
    // Each queued stage, anywhere in its row, opens its run.
    const rows = queue.querySelectorAll('li')
    assert.equal(rows.length, 2)
    for (const row of rows) {
      const link = row.querySelector('a')!
      assert.equal(link.getAttribute('href'), '/runs/run-182')
      assert(link.contains(row.querySelector('.m-queue__name')))
    }
    assert(rows[0]!.querySelector('a')!.contains(bar))
    const workers = panel('Worker nodes')
    within(workers).getByText('bern')
    within(workers).getByText('Idle')
    within(workers).getByText('Busy')
    // A busy node opens the run it is on; an idle one opens nothing.
    assert.equal(
      within(workers)
        .getByText('NoMac: 7f3a9c')
        .closest('a')!
        .getAttribute('href'),
      '/runs/run-182',
    )
    assert.equal(within(workers).getByText('bern').closest('a'), null)
    assert.equal(
      within(workers).getByRole('link', { name: 'Nodes' }).getAttribute('href'),
      '/nodes',
    )
    const builds = panel('Recent builds')
    assert.match(builds.textContent!, /Alpha 4\.18\.2 \(26110803\)/)
    assert.match(builds.textContent!, /84\.1 MB/)
    // A build opens the run that published it; one whose run is gone, nothing.
    assert.equal(
      within(builds)
        .getByText(/Alpha 4\.18\.2/)
        .closest('a')!
        .getAttribute('href'),
      '/runs/build-run-3',
    )
    assert.equal(
      within(builds)
        .getByText(/Alpha 4\.18\.1/)
        .closest('a'),
      null,
    )
  })

  it('updates the queue, inserts a new run’s chip and announces it from /live, then reads the dashboard again', async () => {
    const app = dashboardFor()
    await loaded()
    await act(async () => app.live.socket.accept())
    const sent = app.live.socket.sent as Array<Record<string, unknown>>
    assert(
      sent.some(
        (message) =>
          message.subscribe === 'queue' && message.key === 'dashboard-queue',
      ),
    )
    // The queue as it subscribed: drawn, not read again.
    const before = dashboardReads(app).length
    await act(async () =>
      app.live.socket.frame({
        key: 'dashboard-queue',
        event: 'queue',
        data: queued,
      }),
    )
    assert.equal(dashboardReads(app).length, before)
    const next: QueueEntry[] = [
      {
        job: 'run-283',
        project: 'tools',
        workflow: 'build',
        number: 283,
        branch: 'develop',
        stage: 'checkout',
        status: 'queued',
      },
    ]
    app.node.set('/api/v2/dashboard', () => new Promise(() => undefined))
    await act(async () =>
      app.live.socket.frame({
        key: 'dashboard-queue',
        event: 'queue',
        data: next,
      }),
    )
    await within(panel('Queue')).findByText('tools · checkout')
    assert.equal(
      panel('Queue').querySelector('.m-count')!.textContent,
      '0 running',
    )
    screen.getByText('0 running, 1 queued')
    // Run 283 takes develop's place at the front of Tools' runs.
    const chips = card('Tools').querySelectorAll(
      '.m-runchips a.m-runchip:not(.m-runchip--more)',
    )
    assert.deepEqual(
      [...chips].map((chip) => chip.getAttribute('aria-label')),
      [
        'develop, Run 283, Queued',
        'paul/offline, Run 282, Running',
        'main, Run 280, Failed',
      ],
    )
    await until(
      () => dashboardReads(app).length > before,
      'the dashboard read again',
    )
    // A frame that is not the queue, or not a queue, changes nothing.
    await act(async () => {
      app.live.socket.frame({ key: 'dashboard-queue', event: 'status' })
      app.live.socket.frame({
        key: 'dashboard-queue',
        event: 'queue',
        data: 'nonsense',
      })
    })
    within(panel('Queue')).getByText('tools · checkout')
    await act(async () =>
      app.live.socket.frame({
        key: 'dashboard-queue',
        event: 'queue',
        data: [],
      }),
    )
    screen.getByText('Nothing is running', { selector: '[role=status]' })
  })

  it('keeps unfinished runs’ chips at their status from /live', async () => {
    const app = dashboardFor()
    await loaded()
    await act(async () => app.live.socket.accept())
    const sent = app.live.socket.sent as Array<Record<string, unknown>>
    const watched = sent
      .filter(
        (message) => message.subscribe === 'status' && message.run != null,
      )
      .map((message) => message.run)
      .sort()
    // The running run and the running build's run among the chips shown;
    // finished ones are not watched.
    assert.deepEqual(watched, ['build-run-0', 'run-282'])
    await act(async () => {
      app.live.socket.frame({
        key: 'run-status:run-282',
        event: 'run',
        data: { status: 'failed' },
      })
      app.live.socket.frame({
        key: 'run-status:build-run-0',
        event: 'run',
        data: { status: 'succeeded' },
      })
      // Not a status, or not its run's line: ignored.
      app.live.socket.frame({ key: 'run-status:run-282', event: 'stages' })
      app.live.socket.frame({
        key: 'run-status:run-282',
        event: 'run',
        data: {},
      })
    })
    within(card('Tools')).getByRole('link', {
      name: 'paul/offline, Run 282, Failed',
    })
    within(card('Fixture')).getByRole('link', {
      name: 'master, build 26110800, Succeeded, 1d',
    })
  })

  it('offers Add project to managers and administrators on the master only', async () => {
    dashboardFor('manager')
    await loaded()
    assert.equal(
      screen.getByRole('link', { name: 'Add project' }).getAttribute('href'),
      '/projects/new',
    )
    cleanup()
    dashboardFor('developer')
    await loaded()
    assert.equal(screen.queryByRole('link', { name: 'Add project' }), null)
    // A developer sees the workers, without the Nodes link.
    assert.equal(
      within(panel('Worker nodes')).queryByRole('link', { name: 'Nodes' }),
      null,
    )
  })

  it('draws the host’s copy: no workers and no Add project', async () => {
    const app = dashboardFor(
      'admin',
      'host',
      answer({ nodes: undefined as never }),
    )
    await loaded()
    assert(app.node.requests.includes('GET /api/v2/dashboard'))
    assert.equal(screen.queryByRole('region', { name: 'Worker nodes' }), null)
    assert.equal(screen.queryByRole('link', { name: 'Add project' }), null)
    panel('Queue')
    panel('Recent builds')
  })

  it('shows the page’s shape while it loads, and a failed read with Retry', async () => {
    const app = dashboardFor(
      'admin',
      'master',
      () => new Promise<Response>(() => undefined),
    )
    await page()
    screen.getByRole('status', { name: 'Loading projects' })
    cleanup()
    const failing = dashboardFor('admin', 'master', {
      status: 500,
      body: { error: 'The database is locked' },
    })
    await screen.findByRole('heading', {
      name: 'Projects & apps could not be read',
    })
    const reason = screen.getByText('The database is locked')
    const retry = screen.getByRole('button', { name: 'Retry' })
    retry.focus()
    // Failing again for another reason, only the reason swaps.
    failing.node.set('/api/v2/dashboard', {
      status: 500,
      body: { error: 'The disk is full' },
    })
    await act(async () => retry.click())
    assert(swaps(await screen.findByText('The disk is full')))
    assert(!reason.isConnected)
    assert(document.activeElement === retry, 'Retry stays, and keeps focus')
    failing.node.set('/api/v2/dashboard', answer())
    await act(async () => retry.click())
    await screen.findByRole('region', { name: 'Summary' })
    void app
  })

  it('is the master’s home for developers and up, at /', async () => {
    renderApp({
      path: '/',
      replies: shellReplies('developer', 'master', {
        '/api/v2/dashboard': answer(),
      }),
    })
    await loaded()
    assert.equal(where.path, '/')
    // The sidebar marks Projects & apps current there.
    assert.equal(
      document
        .querySelector('.m-sidebar nav [aria-current="page"]')
        ?.textContent?.slice(1),
      'Projects & apps',
    )
  })

  it('answers a tester the 404 inside the shell: to her, projects do not exist', async () => {
    for (const path of ['/projects', '/projects/fixture', '/projects/new']) {
      renderApp({ path, replies: shellReplies('tester') })
      await screen.findByRole('heading', {
        level: 1,
        name: 'Not found',
      })
      screen.getByText('There is no such page')
      cleanup()
    }
    // A developer who may not add projects reads the 403 on the wizard.
    renderApp({ path: '/projects/new', replies: shellReplies('developer') })
    await screen.findByText(/^Add a project is for /)
  })

  it('puts a queued run first among its project’s chips, in place of its branch’s', () => {
    const card = fixture()
    assert.deepEqual(
      withQueued(card, [
        { ...queued[0]!, job: 'run-190', number: 190, branch: 'develop' },
        { ...queued[0]!, project: 'website' },
      ]).map((run) => `${run.number} ${run.status}`),
      ['190 running', '182 running'],
    )
    assert.equal(withQueued(card, queued).length, 2)
  })
})

describe('U8 Projects & apps while it is open', () => {
  let style: HTMLStyleElement | undefined
  afterEach(() => {
    style?.remove()
    style = undefined
  })
  /** The stylesheet's transitions, so what leaves is held until its own ends. */
  const moving = (): void => {
    style = document.createElement('style')
    style.textContent = '.m-grow, .m-filter__opt { transition-duration: 0.2s; }'
    document.head.append(style)
  }
  const settle = (reveal: Element): void => {
    fireEvent.transitionEnd(reveal, { propertyName: 'grid-template-rows' })
  }
  const isOpen = (element: Element): boolean =>
    element.closest('.m-grow')!.hasAttribute('data-open')
  /** Reads the dashboard again, answered with this. */
  const next = async (
    app: ReturnType<typeof renderApp>,
    fields: Partial<DashboardData>,
  ): Promise<void> => {
    app.node.set('/api/v2/dashboard', answer(fields))
    const before = dashboardReads(app).length
    await act(async () => app.invalidations.invalidate('queue'))
    await until(() => dashboardReads(app).length > before, 'the next read')
    await act(async () => await new Promise((done) => setTimeout(done, 40)))
  }
  const LAPSED =
    'The Apple ID session for builds@example.com has lapsed: sign in again with mason apple sign-in'
  /** The shell's status as /live sends it once it changed, with this warning or none. */
  const status = async (
    app: ReturnType<typeof renderApp>,
    appleNotice?: string,
  ): Promise<void> => {
    await act(async () =>
      app.live.socket.frame({
        key: 'shell-status',
        event: 'status',
        data: {
          ...masterStatus,
          ...(appleNotice == null ? {} : { appleNotice }),
        },
      }),
    )
    await act(async () => await new Promise((done) => setTimeout(done, 40)))
  }
  const banner = (): HTMLElement | null =>
    document.querySelector<HTMLElement>('.m-page .m-banner')
  const stage = (
    name: string,
    fields: Partial<QueueEntry> = {},
  ): QueueEntry => ({
    job: `job-${name}`,
    project: 'website',
    workflow: 'build',
    number: 400,
    branch: name,
    stage: name,
    status: 'queued',
    ...fields,
  })
  const queueRows = (): HTMLElement[] => [
    ...panel('Queue').querySelectorAll('li'),
  ]
  const names = (rows: readonly Element[]): string[] =>
    rows.map((row) => row.querySelector('.m-queue__name')!.textContent!)
  /** A project's card, once its row has opened. */
  const cardOf = async (name: string): Promise<HTMLElement> =>
    (await screen.findByRole('heading', { level: 2, name })).closest('article')!
  const chips = (project: string): HTMLElement[] => [
    ...card(project).querySelectorAll<HTMLElement>(
      '.m-runchips a.m-runchip:not(.m-runchip--more)',
    ),
  ]

  it('warns above the tiles with a link to the Apple ID card, changes only the sentence, and collapses once signed in', async () => {
    moving()
    const app = dashboardFor('admin', 'master', answer(), {
      '/api/v2/status': { ...masterStatus, appleNotice: LAPSED },
    })
    await loaded()
    const warning = banner()!
    assert(warning.classList.contains('m-banner--warning'))
    within(warning).getByText('Apple ID for Xcode downloads')
    within(warning).getByText(LAPSED)
    const link = within(warning).getByRole('link', { name: 'Open Settings' })
    assert.equal(link.getAttribute('href'), '/settings#apple-session')
    const tiles = screen.getByRole('region', { name: 'Summary' })
    assert(
      (warning.compareDocumentPosition(tiles) &
        Node.DOCUMENT_POSITION_FOLLOWING) !==
        0,
      'above the tiles',
    )
    const refused = 'Apple refused the sign-in for builds@example.com'
    await status(app, refused)
    assert(banner() === warning, 'the same banner')
    assert(within(warning).getByRole('link') === link, 'the same link')
    within(warning).getByText(refused)
    assert(within(warning).queryByText(LAPSED) == null)
    await status(app)
    assert(banner() === warning && !isOpen(warning), 'it is collapsing')
    settle(warning.closest('.m-grow')!)
    assert(banner() == null)
    // It grows in the same way, and with no notice there was none at first.
    cleanup()
    const quiet = dashboardFor()
    await loaded()
    assert(banner() == null)
    await status(quiet, LAPSED)
    assert(isOpen(banner()!))
  })

  it('the warning comes as the session lapses and goes once someone signs in, the queue unchanged and no dashboard answer needed', async () => {
    const app = dashboardFor()
    await loaded()
    await act(async () => app.live.socket.accept())
    app.node.set('/api/v2/dashboard', () => new Promise(() => undefined))
    assert(banner() == null)
    await status(app, LAPSED)
    within(banner()!).getByText(LAPSED)
    await status(app)
    assert(banner() == null)
  })

  it('finds the rows that changed places, whatever came and went between them', () => {
    assert.deepEqual(movedKeys(['a', 'b', 'c'], ['a', 'b', 'c']), [])
    assert.deepEqual(movedKeys(['a', 'b', 'c'], ['c', 'a', 'b']), ['c'])
    assert.deepEqual(movedKeys(['a', 'b', 'c'], ['x', 'a', 'y', 'c']), [])
    assert.deepEqual(movedKeys([], ['a']), [])
  })

  it('keeps no queue of an earlier answer, however many stages have come and gone', async () => {
    setFlagsFromString('--expose-gc')
    const collect = runInNewContext('gc') as () => void
    const drawn: Array<WeakRef<QueueEntry>> = []
    const at = (n: number): JSX.Element => {
      const queue = [0, 1, 2].map((k) => stage(`s${n + k}`))
      for (const entry of queue) drawn.push(new WeakRef(entry))
      return (
        <MemoryRouter>
          <QueuePanel queue={queue} />
        </MemoryRouter>
      )
    }
    // Each time one joins and the first leaves: the queue is never empty.
    const { rerender } = render(at(0))
    for (let n = 1; n < 40; n++) {
      rerender(at(n))
      await act(async () => await new Promise((done) => setTimeout(done, 20)))
    }
    assert.equal(queueRows().length, 3)
    collect()
    const alive = drawn.filter((entry) => entry.deref() != null).length
    assert(alive <= 24, `${alive} of ${drawn.length} entries are kept`)
  })

  it('tells rows of one key apart', () => {
    assert.deepEqual(distinctKeys(['a', 'b', 'a', '1 a', 'a']), [
      '0 a',
      '0 b',
      '1 a',
      '0 1 a',
      '2 a',
    ])
    // A name made like another's key stays its own, and changes no other's.
    const names = ['a', 'a', '0 a', '1 a', '1 a', 'a (2)', 'a #1']
    const keys = distinctKeys(names)
    assert.equal(new Set(keys).size, names.length)
    assert.deepEqual(distinctKeys(names.slice(0, 2)), keys.slice(0, 2))
  })

  const workers = (names: string[]): NonNullable<DashboardData['nodes']> =>
    names.map((name) => ({ name, status: 'idle', detail: '' }))

  it('a row that changed places never takes the key of one named like a moved row', async () => {
    // Each order names a row as some key of the other might be made.
    for (const other of ['a #1', '1 a', '0 a', '1 0 a', '0 0 a']) {
      const app = dashboardFor(
        'admin',
        'master',
        answer({ nodes: workers([other, 'a']) }),
      )
      await loaded()
      const list = (): HTMLElement[] => [
        ...panel('Worker nodes').querySelectorAll<HTMLElement>('li'),
      ]
      const [stays] = list()
      await next(app, { nodes: workers(['a', other]) })
      assert.equal(list().length, 2, other)
      assert(list()[1] === stays, `${other} keeps its element`)
      assert.equal(
        new Set(list().map((row) => row.dataset.row)).size,
        2,
        `${other}: a name for each row`,
      )
      cleanup()
    }
  })

  it('two workers of one name are two rows that stay', async () => {
    const worker = (
      name: string,
      detail: string,
    ): NonNullable<DashboardData['nodes']>[number] => ({
      name,
      status: 'idle',
      detail,
    })
    const nodes = [
      worker('mini', 'one'),
      worker('studio', 'two'),
      worker('mini', 'three'),
    ]
    const app = dashboardFor('admin', 'master', answer({ nodes }))
    await loaded()
    const list = (): HTMLElement[] => [
      ...panel('Worker nodes').querySelectorAll('li'),
    ]
    const rows = list()
    assert.equal(rows.length, 3)
    await next(app, { nodes })
    await next(app, { nodes })
    assert.equal(list().length, 3)
    assert(
      list().every(
        (row, at) =>
          row === rows[at] && isOpen(row.querySelector('.m-queue__name')!),
      ),
    )
  })

  it('a live event draws again only the rows and cards that show what it changed', async () => {
    const app = dashboardFor()
    await loaded()
    await act(async () => app.live.socket.accept())
    // A row's or a card's link is made each time it is drawn, from its name.
    const drawn = new Map<string, number>()
    const real = globalThis.encodeURIComponent
    const during = async (event: () => void): Promise<string[]> => {
      drawn.clear()
      globalThis.encodeURIComponent = (text): string => {
        drawn.set(String(text), (drawn.get(String(text)) ?? 0) + 1)
        return real(text)
      }
      try {
        await act(async () => event())
        await act(async () => await new Promise((done) => setTimeout(done, 40)))
      } finally {
        globalThis.encodeURIComponent = real
      }
      return [
        'com.example.alpha',
        'com.example.beta',
        'website',
        'tools',
      ].filter((name) => drawn.has(name))
    }
    const status = (run: string, to: string) => (): void =>
      app.live.socket.frame({
        key: `run-status:${run}`,
        event: 'run',
        data: { status: to },
      })
    // The status it already shows, then one build's, then one run's.
    assert.deepEqual(await during(status('build-run-0', 'running')), [])
    assert.deepEqual(await during(status('build-run-0', 'failed')), [
      'com.example.alpha',
    ])
    assert.deepEqual(await during(status('run-282', 'failed')), ['tools'])
    // The queue is drawn by its panel and by cards that show runs.
    app.node.set('/api/v2/dashboard', () => new Promise(() => undefined))
    const frame = (data: QueueEntry[]) => (): void =>
      app.live.socket.frame({ key: 'dashboard-queue', event: 'queue', data })
    assert.deepEqual(await during(frame(queued.slice(0, 1))), [
      'website',
      'tools',
    ])
    // The filter draws a card it narrows once, and none it leaves as it is.
    const field = screen.getByRole('searchbox', { name: 'Filter app IDs' })
    const type = (value: string) => (): void =>
      void fireEvent.change(field, { target: { value } })
    await during(type('example.a'))
    assert.deepEqual(await during(type('example.al')), [])
    assert(!drawn.has('fixture'))
  })

  it('a stage joins, starts above an older one and leaves, the others keeping their elements and focus following it', async () => {
    moving()
    const older = stage('older', { number: 401 })
    const newer = stage('newer', { number: 402 })
    const app = dashboardFor('admin', 'master', answer({ queue: [older] }))
    await loaded()
    await act(async () => app.live.socket.accept())
    app.node.set('/api/v2/dashboard', () => new Promise(() => undefined))
    const frame = async (data: QueueEntry[]): Promise<void> => {
      await act(async () =>
        app.live.socket.frame({
          key: 'dashboard-queue',
          event: 'queue',
          data,
        }),
      )
      await act(async () => await new Promise((done) => setTimeout(done, 40)))
    }
    const [waiting] = queueRows()
    await frame([older, newer])
    assert.deepEqual(names(queueRows()), ['website · older', 'website · newer'])
    assert(queueRows()[0] === waiting, 'the older row stays')
    const queued = queueRows()[1]!
    const reveal = queued.querySelector('.m-grow')!
    assert(reveal.hasAttribute('data-open'))
    assert(reveal.classList.contains('m-grow--reach'))
    queued.querySelector('a')!.focus()

    // It starts: its old place collapses below the older one as it grows in above.
    await frame([
      { ...newer, status: 'running', elapsed: 1_000, progress: 0.1 },
      older,
    ])
    const [started, still, leaving] = queueRows()
    assert.equal(queueRows().length, 3)
    assert(still === waiting, 'the older row stays')
    assert(leaving === queued)
    assert.equal(reveal.hasAttribute('data-open'), false)
    assert.equal(names([started!])[0], 'website · newer')
    assert(isOpen(started!.querySelector('a')!))
    within(started!).getByText('Running')
    assert(document.activeElement === started!.querySelector('a'))
    settle(reveal)
    assert.equal(queueRows().length, 2)

    // Its share grows on the same fill, and the row stays.
    const fill = started!.querySelector<HTMLElement>('.m-progress__running')!
    assert.equal(fill.style.transform, 'translateX(-90%)')
    await frame([
      { ...newer, status: 'running', elapsed: 2_000, progress: 0.5 },
      older,
    ])
    assert(queueRows()[0] === started)
    assert(started!.querySelector('.m-progress__running') === fill)
    assert.equal(fill.style.transform, 'translateX(-50%)')

    // Both go: each is held until it has closed, then the empty line shows.
    await frame([])
    assert.deepEqual(
      queueRows().map((row) =>
        row.querySelector('.m-grow')!.hasAttribute('data-open'),
      ),
      [false, false],
    )
    within(panel('Queue')).getByText('Nothing is running.')
    for (const row of queueRows()) settle(row.querySelector('.m-grow')!)
    assert.equal(queueRows().length, 0)
  })

  it('leaves focus where the viewer has put it when a row changes places', async () => {
    const [a, b] = [stage('a'), stage('b')]
    const app = dashboardFor('admin', 'master', answer({ queue: [a, b] }))
    await loaded()
    const field = screen.getByRole('searchbox', { name: 'Filter app IDs' })
    field.focus()
    await next(app, { queue: [b, a] })
    assert.deepEqual(names(queueRows()), ['website · b', 'website · a'])
    assert(document.activeElement === field)
    // And back again: each move is a new row, with none left behind.
    await next(app, { queue: [a, b] })
    await next(app, { queue: [b, a] })
    assert.equal(queueRows().length, 2)
  })

  it('the filter collapses the projects and app IDs it drops, and grows them back', async () => {
    moving()
    dashboardFor()
    await loaded()
    const field = screen.getByRole('searchbox', { name: 'Filter app IDs' })
    const kept = card('Fixture')
    const website = card('Website')
    const rows = (): HTMLElement[] => [
      ...kept.querySelectorAll<HTMLElement>('.m-list > li'),
    ]
    const [alpha, beta] = rows()
    fireEvent.change(field, { target: { value: 'beta' } })
    assert(card('Fixture') === kept && isOpen(kept))
    assert(!isOpen(website))
    assert(!isOpen(alpha!.querySelector('.m-approw')!))
    assert(isOpen(beta!.querySelector('.m-approw')!))
    settle(website.closest('.m-grow')!)
    assert(screen.queryByRole('heading', { name: 'Website' }) == null)
    // One that comes back while it leaves is the same element.
    fireEvent.change(field, { target: { value: '' } })
    assert(rows()[0] === alpha && isOpen(alpha!.querySelector('.m-approw')!))
    assert(screen.queryByRole('heading', { name: 'Website' }) == null)
    assert(isOpen(await cardOf('Website')))
    fireEvent.change(field, { target: { value: 'nothing-like-it' } })
    for (const name of ['Fixture', 'Website', 'Tools'])
      settle(card(name).closest('.m-grow')!)
    assert(isOpen(screen.getByRole('heading', { name: 'No projects match.' })))
  })

  it('one chip joins for a run on a new branch and for a branch’s first build, the words for none and “+N more” giving way', async () => {
    moving()
    const app = dashboardFor()
    await loaded()
    const before = chips('Tools')
    const more = (): HTMLElement | null =>
      card('Tools').querySelector('.m-runchip--more')
    assert.equal(more()!.textContent, '+2 more')
    const moreLink = more()
    await next(app, {
      queue: [
        stage('checkout', {
          job: 'run-283',
          project: 'tools',
          number: 283,
          branch: 'new',
        }),
      ],
    })
    const shown = chips('Tools')
    assert.equal(shown[0]!.getAttribute('aria-label'), 'new, Run 283, Queued')
    assert(isOpen(shown[0]!))
    assert(
      before.every((link, at) => shown[at + 1] === link),
      'the others are the same links',
    )
    assert.deepEqual(shown.map(isOpen), [true, true, true, false])
    assert(more() === moreLink && more()!.textContent === '+3 more')
    settle(before[2]!.closest('.m-grow')!)
    assert.equal(chips('Tools').length, 3)

    const none = within(card('Website')).getByText('No runs yet.')
    assert(isOpen(none))
    const fixed = fixture()
    fixed.apps[1]!.builds = [
      { branch: 'master', buildNumber: '1', at: NOW, status: 'succeeded' },
    ]
    fixed.apps[1]!.branches = 1
    fixed.apps[0]!.branches = 3
    fixed.apps[0]!.builds = fixed.apps[0]!.builds.slice(0, 3)
    await next(app, {
      projects: [
        fixed,
        {
          ...website(),
          runs: [
            {
              id: 'run-1',
              branch: 'master',
              number: 1,
              status: 'queued',
              workflow: 'build',
            },
          ],
        },
        tools(),
      ],
      queue: [],
    })
    assert(!isOpen(none))
    assert.equal(chips('Website').length, 1)
    const built = within(card('Fixture')).getByRole('img', {
      name: /^master, build 1, Succeeded/,
    })
    assert(isOpen(built))
    assert(!isOpen(within(card('Fixture')).getByText('No builds yet')))
    assert(!isOpen(card('Fixture').querySelector('.m-runchip--more')!))
  })

  it('a chip keeps its link and focus as its status and its build change', async () => {
    const app = dashboardFor()
    await loaded()
    await act(async () => app.live.socket.accept())
    const [chip] = chips('Tools')
    chip!.focus()
    await act(async () =>
      app.live.socket.frame({
        key: 'run-status:run-282',
        event: 'run',
        data: { status: 'failed' },
      }),
    )
    assert(chips('Tools')[0] === chip)
    assert.equal(
      chip!.getAttribute('aria-label'),
      'paul/offline, Run 282, Failed',
    )
    assert(document.activeElement === chip)
    const [built] = chips('Fixture')
    const branch = built!.querySelector('.m-runchip__branch')
    const rebuilt = fixture()
    Object.assign(rebuilt.apps[0]!.builds[0]!, {
      buildNumber: '26120100',
      at: NOW,
    })
    await next(app, { projects: [rebuilt, website(), tools()] })
    assert(chips('Fixture')[0] === built)
    assert(built!.querySelector('.m-runchip__branch') === branch)
    assert.match(built!.getAttribute('aria-label')!, /build 26120100/)
  })

  it('a value that changes replaces its own element alone', async () => {
    const app = dashboardFor()
    await loaded()
    const tiles = screen.getByRole('region', { name: 'Summary' })
    /** Each value's element, by a name. */
    const parts = (): Record<string, Element | null> => {
      const metrics = [...tiles.querySelectorAll('.m-t-metric .m-arrive')]
      const row = queueRows()[0]!
      return {
        projects: metrics[0]!,
        apps: metrics[1]!,
        rate: metrics[2]!,
        storage: metrics[3]!,
        ring: tiles.querySelector('.m-gauge'),
        commit: card('Fixture').querySelector('.m-commit'),
        hook: card('Fixture').querySelector('.m-card__header .m-status'),
        running: panel('Queue').querySelector('.m-count .m-arrive'),
        pill: row.querySelector('.m-status'),
        worker: panel('Worker nodes').querySelector('.m-status'),
      }
    }
    let was = parts()
    const changes = async (
      fields: Partial<DashboardData>,
      expected: string[],
    ): Promise<void> => {
      await next(app, fields)
      const now = parts()
      assert.deepEqual(
        Object.keys(now).filter((key) => now[key] !== was[key]),
        expected,
      )
      was = now
    }
    const { tiles: figures } = answer()
    await changes({ tiles: { ...figures, projects: 3 } }, ['projects'])
    await changes({ tiles: { ...figures, projects: 3, successRate: 0.5 } }, [
      'rate',
      'ring',
    ])
    const steady = { tiles: { ...figures, projects: 3, successRate: 0.5 } }
    const pushed = fixture()
    pushed.latest = {
      ...pushed.latest!,
      commit: 'ffffffff00',
      description: 'x',
    }
    const projects = [pushed, website(), tools()]
    await changes({ ...steady, projects }, ['commit'])
    const unhooked = [{ ...pushed, webhook: false }, website(), tools()]
    await changes({ ...steady, projects: unhooked }, ['hook'])
    await changes(
      {
        ...steady,
        projects: unhooked,
        nodes: [
          { ...answer().nodes![0]!, status: 'offline' },
          answer().nodes![1]!,
        ],
      },
      ['worker'],
    )
    await changes(
      {
        ...steady,
        projects: unhooked,
        nodes: [
          { ...answer().nodes![0]!, status: 'offline' },
          answer().nodes![1]!,
        ],
        queue: queued.map((entry) => ({ ...entry, status: 'running' })),
      },
      ['running'],
    )
  })

  it('swaps an app row’s icon, name and platforms and a card’s name, branch and repository each in its own Resize, keeping their links', async () => {
    const app = dashboardFor()
    await loaded()
    const parts = (): Record<string, Element> => {
      const head = card('Fixture').querySelector('.m-card__header')!
      const row = within(card('Fixture'))
        .getByRole('link', { name: 'com.example.beta' })
        .closest('.m-approw')!
      return {
        title: head.querySelector('h2')!.parentElement!,
        repository: head.querySelector('.m-list__extra > *')!,
        icon: row.querySelector('.m-glyphbox .m-icon')!,
        name: row.querySelector('.m-list__sub')!.parentElement!,
        platforms: row.querySelector('.m-approw__platforms')!,
        headLink: head.querySelector('a')!,
        rowLink: row.querySelector('a')!,
      }
    }
    let was = parts()
    for (const [name, part] of Object.entries(was))
      if (!name.endsWith('Link'))
        assert(part.parentElement!.matches('.m-resize'), name)
    const changes = async (
      fields: Partial<DashboardData['projects'][number]>,
      expected: string[],
    ): Promise<void> => {
      await next(app, { projects: [{ ...fixture(), ...fields }, website()] })
      const now = parts()
      assert.deepEqual(
        Object.keys(now).filter((key) => now[key] !== was[key]),
        expected,
      )
      was = now
    }
    const beta = (
      fields: Partial<DashboardData['projects'][number]['apps'][number]>,
    ): Partial<DashboardData['projects'][number]> => ({
      apps: [fixture().apps[0]!, { ...fixture().apps[1]!, ...fields }],
    })
    await changes({}, [])
    await changes(beta({ platforms: ['macos', 'tvos'] }), ['platforms'])
    await changes(beta({ platforms: ['android', 'macos'] }), [
      'icon',
      'platforms',
    ])
    await changes(beta({ platforms: [] }), ['icon', 'platforms'])
    assert.equal(was.platforms!.textContent, '')
    await changes(beta({ platforms: [], name: 'Gamma' }), ['name'])
    await changes({}, ['icon', 'name', 'platforms'])
    await changes({ defaultBranch: 'develop' }, ['title'])
    await changes({ defaultBranch: 'develop', repository: undefined }, [
      'repository',
    ])
    assert.equal(was.repository!.textContent, '')
  })

  it('keeps the Projects tile’s names until they have closed, and draws none for a tile that never had them', async () => {
    moving()
    const ios = answer({ filter: { platform: 'ios' } })
    dashboardFor('admin', 'master', answer(), {
      '/api/v2/dashboard?platform=ios': ios,
    })
    await loaded()
    const tile = (): HTMLElement =>
      screen
        .getByRole('region', { name: 'Summary' })
        .querySelector<HTMLElement>('.m-stat')!
    const foot = tile().querySelector('.m-stat__foot')!
    assert(isOpen(foot))
    const pills = screen.getByRole('group', { name: 'Platform' })
    await act(async () =>
      within(pills).getByRole('button', { name: 'iOS 1' }).click(),
    )
    await until(() => !isOpen(foot), 'the names collapsing')
    assert.match(foot.textContent!, /fixture, website/)
    settle(foot.closest('.m-grow')!)
    assert(tile().querySelector('.m-stat__foot') == null)
    // The App IDs tile has a meter and never a foot.
    assert(
      document
        .querySelectorAll('.m-tiles > .m-stat')[1]!
        .querySelector('.m-stat__foot') == null,
    )
  })

  it('a platform’s pill opens a frame after it joins, and one that goes is not choosable until its transition ends', async () => {
    moving()
    const app = dashboardFor()
    await loaded()
    const track = screen.getByRole('group', { name: 'Platform' })
    const pills = (): HTMLButtonElement[] =>
      [...track.children].filter(
        (child): child is HTMLButtonElement => child.tagName === 'BUTTON',
      )
    const [all, ios] = pills()
    ios!.focus()
    const { counts } = answer()
    app.node.set(
      '/api/v2/dashboard',
      answer({ counts: { ...counts, windows: 1 } }),
    )
    await act(async () => app.invalidations.invalidate('queue'))
    await until(() => pills().length === 5, 'the Windows pill')
    await until(
      () => !pills()[4]!.hasAttribute('data-closed'),
      'the pill opening',
    )
    assert(pills()[0] === all && pills()[1] === ios)
    assert(document.activeElement === ios)
    assert.equal(all!.ariaPressed, 'true')
    const windows = pills()[4]!
    await next(app, {})
    assert(windows.isConnected && windows.disabled)
    assert(windows.hasAttribute('data-closed'))
    fireEvent.transitionEnd(windows, { propertyName: 'grid-template-columns' })
    assert(windows.isConnected)
    fireEvent.transitionEnd(windows, { propertyName: 'opacity' })
    assert.equal(windows.isConnected, false)
    // With no transition it goes at once.
    style!.remove()
    await next(app, { counts: { ...counts, macos: 0 } })
    assert.deepEqual(
      pills().map((pill) => pill.textContent),
      ['All 2', 'iOS 1', 'Android 1'],
    )
    assert(pills()[1] === ios && document.activeElement === ios)
  })

  it('the project’s chip goes in its own place when every project is chosen', async () => {
    renderApp({
      path: '/projects?project=fixture',
      replies: shellReplies('admin', 'master', {
        '/api/v2/dashboard?project=fixture': answer({
          filter: { project: 'fixture' },
          projects: [fixture()],
        }),
        '/api/v2/dashboard': answer(),
      }),
    })
    await loaded()
    const pills = [...screen.getByRole('group', { name: 'Platform' }).children]
    const holder = document.querySelector('.m-dashboard__project')!
    assert(holder.hasAttribute('data-open'))
    await act(async () => holder.querySelector('button')!.click())
    await until(() => !holder.hasAttribute('data-open'), 'the chip gone')
    assert(holder.querySelector('button') == null)
    const now = screen.getByRole('group', { name: 'Platform' }).children
    assert(pills.every((pill, at) => now[at] === pill))
  })

  it('typing in the filter draws no card again: its ages are as of the latest answer', async () => {
    const app = dashboardFor()
    await loaded()
    const age = (): string =>
      card('Fixture').querySelector('.m-commit__time')!.textContent!
    assert.equal(age(), '5m ago')
    const clock = Date.now
    try {
      const later = clock() + 10 * MINUTE
      Date.now = (): number => later
      const field = screen.getByRole('searchbox', { name: 'Filter app IDs' })
      fireEvent.change(field, { target: { value: 'fix' } })
      await until(
        () => screen.queryByRole('heading', { name: 'Website' }) == null,
        'the other card gone',
      )
      assert.equal(age(), '5m ago')
      app.node.set('/api/v2/dashboard', {
        ...answer(),
        projects: [
          {
            ...fixture(),
            latest: { ...fixture().latest!, at: later - MINUTE },
          },
        ],
      })
      await act(async () => app.invalidations.invalidate('queue'))
      await until(() => age() === '1m ago', 'the new answer’s age')
    } finally {
      Date.now = clock
    }
  })
})
