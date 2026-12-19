import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, it } from 'mocha'
import {
  HOST_UNREACHABLE_ERROR,
  NO_HOST_ERROR,
  type AppData,
  type BranchData,
  type CatalogBuild,
} from '../../../shared/api/index.js'
import { branchKey } from '../../../shared/catalog.js'
import { ApiError } from '../../api/client.js'
import {
  crumbs,
  heading,
  held,
  recorder,
  requested,
  text,
} from '../../test/admin.js'
import {
  nodeInfo,
  renderApp,
  shellReplies,
  until,
  where,
  type Reply,
} from '../../test/render.js'
import { PAGE_TITLE_ID } from '../../ui/PageHeader.js'
import { initials } from './Apps.js'
import { actionFor, NO_IOS_ADDRESS } from './Branch.js'
import { platformPreference, refusalOf, rememberPlatform } from './catalog.js'

const NOW = Date.now()
const APPS = '/api/v2/catalog/apps'
const KEY = branchKey('paul/offline')
const APP = '/api/v2/catalog/apps/7'
const BRANCH = `/api/v2/catalog/apps/7/branches/${KEY}`
const alpha = { id: 7, name: 'Team Station', slug: 'app.teamstation' }

afterEach(() => {
  cleanup()
  document.cookie = 'mason-platform=; Path=/; Max-Age=0'
})

/** The catalog at an address, for a role on a node, with these answers. */
const open = (
  path: string,
  replies: Record<string, Reply>,
  node: 'master' | 'host' = 'host',
  role: 'tester' | 'admin' = 'tester',
): ReturnType<typeof renderApp> =>
  renderApp({
    node: nodeInfo(node),
    path,
    replies: shellReplies(role, node, replies),
  })

const build = (fields: Partial<CatalogBuild> = {}): CatalogBuild => ({
  id: 100,
  platform: 'ios',
  format: 'ipa',
  version: '4.18.3',
  buildNumber: '26110902',
  commit: 'ec24b917a1b2c3d4e5f60718293a4b5c6d7e8f90',
  publishedAt: NOW - 60_000,
  size: 84_100_000,
  variant: '',
  run: null,
  runNumber: null,
  eligible: true,
  ...fields,
})

const branch = (fields: Partial<BranchData> = {}): BranchData => ({
  app: alpha,
  platforms: ['android', 'ios'],
  branch: 'paul/offline',
  builds: [],
  device: false,
  ios: { via: 'here' },
  ...fields,
})

const appData = (fields: Partial<AppData> = {}): AppData => ({
  app: alpha,
  platforms: ['ios', 'android'],
  branches: [
    { name: 'master', time: NOW - 3_600_000 },
    { name: 'paul/offline', time: NOW - 60_000 },
  ],
  latest: { ios: NOW - 60_000, android: NOW - 3_600_000 },
  ...fields,
})

describe('Install apps', () => {
  it('lists the viewer’s apps for the chosen platform, each opening its branches', async () => {
    open('/apps?platform=android', {
      [APPS]: {
        apps: [alpha, { id: 8, name: 'tv', slug: 'app.teamstation.tv' }],
        platforms: ['ios', 'tvos', 'android'],
      },
    })
    await heading('Install apps')
    screen.getByText('Choose an app to browse recent builds.')
    const nav = await screen.findByRole('navigation', {
      name: 'Build platform',
    })
    // The switch lists the apps' platforms in Mason's order.
    assert.deepEqual(
      within(nav)
        .getAllByRole('link')
        .map((link) => text(link)),
      ['iOS', 'Android', 'tvOS'],
    )
    assert.equal(
      within(nav)
        .getByRole('link', { name: /Android/ })
        .getAttribute('aria-current'),
      'true',
    )
    const list = screen.getByRole('region', { name: /^Apps/ })
    const rows = within(list).getAllByRole('link')
    assert.deepEqual(rows.map(text), [
      'TSTeam Stationapp.teamstation',
      'Ttvapp.teamstation.tv',
    ])
    assert.equal(rows[0]!.getAttribute('href'), '/apps/7?platform=android')
    // Choosing a platform keeps the page and remembers the choice.
    await act(async () =>
      within(nav).getByRole('link', { name: /tvOS/ }).click(),
    )
    await until(() => where.path === '/apps?platform=tvos', 'tvOS')
    assert.equal(platformPreference(), 'tvos')
    assert.equal(
      screen
        .getAllByRole('link', { name: /Team Station/ })[0]!
        .getAttribute('href'),
      '/apps/7?platform=tvos',
    )
  })

  it('names the platform in the address from the remembered choice, and says when there are no apps', async () => {
    rememberPlatform('macos')
    open('/apps', { [APPS]: { apps: [], platforms: [] } })
    await screen.findByText('No apps have been configured yet.')
    await until(() => where.path === '/apps?platform=macos', 'macOS')
    assert.equal(
      screen.queryByRole('navigation', { name: 'Build platform' }),
      null,
    )
    assert.deepEqual(crumbs(), ['Mason Host', 'Install apps'])
  })

  it('has no Request run on its list, an app or a branch, even for an administrator', async () => {
    const noRequest = (): void =>
      assert.equal(screen.queryByRole('button', { name: 'Request run' }), null)
    open(
      '/apps?platform=ios',
      { [APPS]: { apps: [alpha], platforms: ['ios'] } },
      'master',
      'admin',
    )
    await heading('Install apps')
    await screen.findByRole('link', { name: /Team Station/ })
    noRequest()
    cleanup()
    open(
      '/apps/7?platform=ios',
      { [`${APP}?platform=ios`]: appData() },
      'master',
      'admin',
    )
    await heading('Team Station')
    noRequest()
    cleanup()
    open(
      `/apps/7/branches/${KEY}?platform=ios`,
      { [`${BRANCH}?platform=ios`]: branch({ builds: [build()] }) },
      'master',
      'admin',
    )
    await heading('paul/offline')
    noRequest()
  })

  it('makes initials for an app’s tile', () => {
    assert.equal(initials('Team Station'), 'TS')
    assert.equal(initials('app.teamstation.tv'), 'AT')
    assert.equal(initials('   '), '?')
  })

  it('says why the catalog cannot be read: tester access, the master’s host missing or away, a host catching up', async () => {
    open('/apps', {
      [APPS]: { status: 403, body: { error: 'Tester access required' } },
    })
    await screen.findByRole('heading', { name: 'Waiting for tester access' })
    screen.getByText(/A Mason administrator needs to grant you tester access/)
    cleanup()
    open(
      '/apps',
      { [APPS]: { status: 503, body: { error: NO_HOST_ERROR } } },
      'master',
      'admin',
    )
    await screen.findByRole('heading', { name: 'No host is linked yet' })
    assert.equal(
      within(document.querySelector('main')!)
        .getByRole('link', { name: /Nodes/ })
        .getAttribute('href'),
      '/nodes',
    )
    cleanup()
    // A tester cannot read Nodes: no link to it.
    open(
      '/apps',
      { [APPS]: { status: 503, body: { error: NO_HOST_ERROR } } },
      'master',
    )
    await screen.findByRole('heading', { name: 'No host is linked yet' })
    assert.equal(
      within(document.querySelector('main')!).queryByRole('link', {
        name: 'Nodes',
      }),
      null,
    )
    cleanup()
    const app = open(
      '/apps',
      { [APPS]: { status: 503, body: { error: HOST_UNREACHABLE_ERROR } } },
      'master',
    )
    await screen.findByRole('heading', { name: 'The host is unreachable' })
    app.node.set(APPS, { apps: [alpha], platforms: ['ios'] })
    await act(async () =>
      screen.getByRole('button', { name: 'Try again' }).click(),
    )
    await screen.findByRole('link', { name: /Team Station/ })
    assert.equal(
      app.node.requests.filter((request) => request === `GET ${APPS}`).length,
      2,
    )
  })

  it('has words for every refusal', () => {
    const words = (status: number, message: string): string =>
      refusalOf(new ApiError(status, message)).title
    assert.equal(
      words(503, 'The host is catching up with the master; try again shortly'),
      'The host is catching up with the master',
    )
    assert.equal(
      words(403, 'This account is not on the host yet'),
      'This account is not on the host yet',
    )
    assert.equal(words(404, 'Build unavailable'), 'Build unavailable')
    assert.equal(words(404, 'Device unavailable'), 'Device unavailable')
    assert.equal(words(404, 'App unavailable'), 'This app is unavailable')
    assert.equal(
      words(410, 'Registration link is unavailable'),
      'The registration link is unavailable',
    )
    assert.equal(
      words(0, 'Mason could not be reached'),
      'The request could not be completed',
    )
  })
})

describe('An app on Install apps', () => {
  it('lists its branches with when each was last built, master first', async () => {
    open('/apps/7?platform=ios', { [`${APP}?platform=ios`]: appData() })
    await heading('Team Station')
    screen.getByText('Branches with builds for iOS.')
    assert.deepEqual(crumbs(), ['Mason Host', 'Install apps', 'Team Station'])
    const list = screen.getByRole('region', { name: 'Branches' })
    const rows = within(list).getAllByRole('link')
    assert.match(text(rows[0]!), /^masterLast built /)
    assert.equal(
      rows[1]!.getAttribute('href'),
      `/apps/7/branches/${KEY}?platform=ios`,
    )
    assert.ok(rows[1]!.querySelector('time[datetime]'))
  })

  it('offers the platforms that have builds when the chosen one has none', async () => {
    open('/apps/7?platform=macos', { [`${APP}?platform=macos`]: appData() })
    await screen.findByText(/There are currently no builds for macOS/)
    const other = screen.getByRole('region', {
      name: 'No builds for this platform',
    })
    const links = within(other).getAllByRole('link')
    assert.deepEqual(
      links.map((link) => text(link).replace(/Last built.*/, '')),
      ['iOS', 'Android'],
    )
    // The link goes stale (inert) under the keyboard: focus goes to the title.
    links[1]!.focus()
    await act(async () => links[1]!.click())
    await until(() => where.path === '/apps/7?platform=android', 'Android')
    assert.equal(platformPreference(), 'android')
    assert.equal(document.activeElement?.id, PAGE_TITLE_ID)
  })

  it('says when the app has no retained builds, and when it is unavailable', async () => {
    open('/apps/7?platform=ios', {
      [`${APP}?platform=ios`]: appData({ branches: [], latest: {} }),
    })
    await screen.findByRole('heading', { name: 'No retained builds yet.' })
    cleanup()
    open('/apps/7?platform=ios', {
      [`${APP}?platform=ios`]: {
        status: 404,
        body: { error: 'App unavailable' },
      },
    })
    await screen.findByRole('heading', { name: 'This app is unavailable' })
    assert.equal(
      screen.getByRole('link', { name: 'Browse apps' }).getAttribute('href'),
      '/apps',
    )
    await heading('App unavailable')
    assert.equal(screen.queryByText(/Branches with builds/), null)
    cleanup()
    const app = open('/apps/nope?platform=ios', {})
    await screen.findByRole('heading', { name: 'This app is unavailable' })
    assert.equal(
      app.node.requests.some((request) => request.includes('/catalog/apps/')),
      false,
    )
  })
})

describe('A branch on Install apps', () => {
  const at = `${BRANCH}?platform=ios`
  const path = `/apps/7/branches/${KEY}?platform=ios`

  it('draws each build with its version, time, size and commit, and every action label', async () => {
    const data = branch({
      device: true,
      builds: [
        build({
          id: 1,
          installUrl: 'itms-services://?action=download-manifest&url=x',
          token: 't',
        }),
        build({ id: 2, eligible: false, version: '4.18.2' }),
        build({
          id: 3,
          download: 'iPhone Simulator',
          format: 'zip',
          size: 92_000_000,
        }),
        build({ id: 4, eligible: true, format: 'ipa' }),
      ],
    })
    open(path, { [at]: data })
    await heading('paul/offline')
    screen.getByText(/iOS builds · newest first/)
    screen.getByText(/Installation links last up to one hour/)
    const install = screen.getByRole('link', {
      name: 'Install 4.18.3 build 26110902',
    })
    // A plain link to the installer: Safari keeps the tap's gesture.
    assert.equal(
      install.getAttribute('href'),
      'itms-services://?action=download-manifest&url=x',
    )
    assert.match(install.className, /m-btn--primary/)
    screen.getByRole('button', {
      name: 'Prepare for this device 4.18.2 build 26110902',
    })
    screen.getByRole('button', {
      name: 'Download 4.18.3 build 26110902 for the iPhone Simulator',
    })
    screen.getByRole('button', { name: 'Install 4.18.3 build 26110902' })
    const row = document.getElementById('build-3')!
    assert.match(text(row), /iPhone Simulator · 92\.0 MB/)
    const sha = row.querySelector('.m-commit__sha')!
    assert.equal(sha.textContent, 'ec24b917a1b2')
    assert.equal(sha.getAttribute('title'), data.builds[2]!.commit)
    assert.deepEqual(crumbs(), [
      'Mason Host',
      'Install apps',
      'Team Station',
      'paul/offline',
    ])
  })

  it('opens an eligible build’s QR code below its row with Scan, one row at a time, minting nothing', async () => {
    const one = 'T'.repeat(43)
    const two = 'U'.repeat(43)
    const node = open(path, {
      [at]: branch({
        device: true,
        deviceName: 'Studio iPhone 15',
        builds: [
          build({
            id: 1,
            installUrl: 'itms-services://?action=download-manifest&url=x',
            token: one,
            expiresAt: NOW + 30 * 60_000,
          }),
          build({
            id: 2,
            version: '4.18.2',
            installUrl: 'itms-services://?action=download-manifest&url=y',
            token: two,
            expiresAt: NOW + 30 * 60_000,
          }),
          build({ id: 3, eligible: false, version: '4.18.1' }),
          build({
            id: 4,
            download: 'iPhone Simulator',
            format: 'zip',
            size: 92_000_000,
          }),
          build({ id: 5, eligible: true, format: 'ipa', version: '4.18.0' }),
        ],
      }),
    }).node
    await heading('paul/offline')
    // Scan only where the row links to its own grant: not Prepare, a
    // download, or an Install answered here.
    const scans = screen.getAllByRole('button', { name: /^Scan to install/ })
    assert.deepEqual(
      scans.map((button) => button.getAttribute('aria-label')),
      [
        'Scan to install 4.18.3 build 26110902',
        'Scan to install 4.18.2 build 26110902',
      ],
    )
    // Closed until asked.
    assert.equal(screen.queryByRole('img', { name: /^QR code/ }), null)
    assert.equal(scans[0]!.getAttribute('aria-expanded'), 'false')
    fireEvent.click(scans[0]!)
    const qr = screen.getByRole('img', {
      name: 'QR code to install 4.18.3 build 26110902',
    })
    assert.equal(qr.getAttribute('src'), `/install/${one}/qr.svg`)
    const row = document.getElementById('build-1')!
    assert(row.contains(qr))
    assert.equal(scans[0]!.getAttribute('aria-expanded'), 'true')
    assert.equal(scans[0]!.getAttribute('aria-controls'), 'build-1-scan')
    assert.match(text(row), /Scan to install 4\.18\.3/)
    assert.match(text(row), /Open Camera on Studio iPhone 15\./)
    assert.match(text(row), /Expires at /)
    // Another row's Scan moves the code there.
    fireEvent.click(scans[1]!)
    assert.equal(document.querySelectorAll('.m-catalog-scan').length, 1)
    assert.equal(
      screen.getByRole('img', { name: /^QR code/ }).getAttribute('src'),
      `/install/${two}/qr.svg`,
    )
    assert.equal(scans[0]!.getAttribute('aria-expanded'), 'false')
    // Its own Scan again closes it.
    fireEvent.click(scans[1]!)
    assert.equal(document.querySelectorAll('.m-catalog-scan').length, 0)
    // Install is the same plain link throughout.
    assert.equal(
      screen
        .getByRole('link', { name: 'Install 4.18.3 build 26110902' })
        .getAttribute('href'),
      'itms-services://?action=download-manifest&url=x',
    )
    // None of it asked for a grant: only the branch was requested.
    assert.equal(
      node.requests.some(
        (request) => request.startsWith('POST') || request.includes('/install'),
      ),
      false,
    )
  })

  it('replaces an expired QR code with Refresh, which asks for the branch again', async () => {
    const node = open(path, {
      [at]: branch({
        device: true,
        deviceName: 'Studio iPhone 15',
        builds: [
          build({
            id: 1,
            installUrl: 'itms-services://?action=download-manifest&url=x',
            token: 'E'.repeat(43),
            expiresAt: NOW - 1000,
          }),
        ],
      }),
    }).node
    await heading('paul/offline')
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Scan to install 4.18.3 build 26110902',
      }),
    )
    const row = document.getElementById('build-1')!
    assert.match(text(row), /QR code expired/)
    assert.match(text(row), /4\.18\.3 · Studio iPhone 15/)
    assert.equal(screen.queryByRole('img', { name: /^QR code/ }), null)
    // The row's own Install is as it was.
    screen.getByRole('link', { name: 'Install 4.18.3 build 26110902' })
    const asked = (): number =>
      node.requests.filter((request) => request === `GET ${at}`).length
    const first = asked()
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Refresh the expired QR code for 4.18.3 build 26110902',
      }),
    )
    await until(() => asked() > first, 'the branch asked for again')
    // The answer to it lands, and the page settles on it.
    await act(
      async () => await new Promise((resolve) => setTimeout(resolve, 20)),
    )
    await screen.findByText('QR code expired')
  })

  it('groups a run’s variants as one build, Default first', async () => {
    open(path, {
      [at]: branch({
        builds: [
          build({ id: 5, run: 'r1', variant: 'staging', token: 'a' }),
          build({ id: 6, run: 'r1', variant: '', token: 'b' }),
          build({ id: 7, version: '4.18.0', buildNumber: '26110101' }),
        ],
      }),
    })
    const group = await screen.findByRole('region', { name: /^4\.18\.3/ })
    assert.match(text(group), /2 variants/)
    assert.deepEqual(
      within(group)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
      [
        'Install 4.18.3 build 26110902 (Default)',
        'Install 4.18.3 build 26110902 (staging)',
      ],
    )
    screen.getByRole('region', { name: 'Builds' })
  })

  it('links iOS installs to the host’s own page without a public master address, and disables them with none', async () => {
    open(
      path,
      {
        [at]: branch({
          ios: { via: 'host', host: 'https://host.example.test' },
          // Even with a grant, the master draws no QR code: the host's page does.
          builds: [
            build({ token: 'H'.repeat(43), installUrl: 'itms-services://x' }),
          ],
        }),
      },
      'master',
    )
    const link = await screen.findByRole('link', {
      name: 'Install on the host 4.18.3 build 26110902',
    })
    assert.equal(screen.queryByRole('button', { name: /^Scan/ }), null)
    assert.equal(
      link.getAttribute('href'),
      `https://host.example.test/apps/7/branches/${KEY}?platform=ios`,
    )
    screen.getByText(/Installs on iPhone and iPad go through the host/)
    cleanup()
    open(
      path,
      { [at]: branch({ ios: { via: 'none' }, builds: [build()] }) },
      'master',
    )
    await screen.findByText(NO_IOS_ADDRESS)
    const row = document.getElementById('build-100')!
    assert.equal(row.getAttribute('aria-disabled'), 'true')
    assert.equal(
      (within(row).getByRole('button') as HTMLButtonElement).disabled,
      true,
    )
    assert.equal(screen.queryByText(/Installation links last/), null)
  })

  it('asks the viewer to register a device, and to prepare a build for theirs', async () => {
    const prepare = recorder(() => ({ status: 200, body: { prepared: true } }))
    const app = open(path, {
      [at]: branch({ builds: [build({ eligible: false })] }),
      'POST /api/v2/catalog/builds/100/install': { kind: 'register' },
      'POST /api/v2/catalog/builds/100/prepare': prepare.reply,
    })
    {
      const target = await screen.findByRole('button', {
        name: 'Register Device for 4.18.3 build 26110902',
      })
      await act(async () => target.click())
    }
    const title = await screen.findByRole('heading', {
      name: 'Prepare your device',
    })
    await until(() => document.activeElement === title, 'focus on the answer')
    screen.getByText(
      'Register or select your iPhone or iPad before installing this build.',
    )
    assert.equal(
      screen
        .getByRole('link', { name: /Register device/ })
        .getAttribute('href'),
      '/devices',
    )
    await act(async () =>
      screen.getByRole('button', { name: 'Back to builds' }).click(),
    )
    assert.equal(
      screen.queryByRole('heading', { name: 'Prepare your device' }),
      null,
    )
    // With a device selected, the build is prepared for it.
    app.node.set('POST /api/v2/catalog/builds/100/install', {
      kind: 'prepare',
      buildId: 100,
    })
    await act(async () =>
      screen
        .getByRole('button', {
          name: 'Register Device for 4.18.3 build 26110902',
        })
        .click(),
    )
    await screen.findByText(/This build does not yet include your device/)
    await act(async () =>
      screen.getByRole('button', { name: 'Prepare for this device' }).click(),
    )
    await screen.findByRole('heading', { name: 'Preparing build' })
    screen.getByText(/This can take several minutes/)
    assert.equal(prepare.bodies.length, 1)
    assert.equal(
      screen.getByRole('link', { name: 'Browse apps' }).getAttribute('href'),
      '/apps',
    )
  })

  it('goes to Devices when there is no device of the viewer’s to prepare for', async () => {
    open(path, {
      [at]: branch({ device: true, builds: [build({ eligible: false })] }),
      'POST /api/v2/catalog/builds/100/install': {
        kind: 'prepare',
        buildId: 100,
      },
      'POST /api/v2/catalog/builds/100/prepare': { prepared: false },
      '/api/v2/devices': {
        devices: [],
        registration: true,
        all: [],
      },
    })
    {
      const target = await screen.findByRole('button', {
        name: 'Prepare for this device 4.18.3 build 26110902',
      })
      await act(async () => target.click())
    }
    {
      const target = await screen.findByRole('button', {
        name: 'Prepare for this device',
      })
      await act(async () => target.click())
    }
    await until(() => where.path === '/devices', 'Devices')
  })

  it('draws the platform its answer is for while another loads, with nothing to install from it', async () => {
    let release: () => void = () => undefined
    open(`/apps/7/branches/${KEY}?platform=android`, {
      [`${BRANCH}?platform=android`]: branch({
        builds: [build({ platform: 'android', format: 'apk' })],
      }),
      [`${BRANCH}?platform=ios`]: async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return new Response(
          JSON.stringify(branch({ builds: [build({ id: 101 })] })),
          { status: 200 },
        )
      },
    })
    const android = await screen.findByRole('button', {
      name: 'Install 4.18.3 build 26110902',
    })
    const platforms = screen.getByRole('navigation', { name: 'Build platform' })
    const ios = within(platforms).getByRole('link', { name: /iOS/ })
    await act(async () => ios.click())
    await until(() => where.path.endsWith('?platform=ios'), 'iOS chosen')
    // The switch shows iOS at once; the page is still Android's, inert.
    assert.equal(ios.getAttribute('aria-current'), 'true')
    screen.getByText(/Android builds · newest first/)
    assert(android.closest('[inert]') != null, 'Android’s Install is inert')
    assert.equal(android.closest('[aria-busy="true"]') != null, true)
    await act(async () => release())
    await screen.findByText(/iOS builds · newest first/)
    const fresh = screen.getByRole('button', {
      name: 'Install 4.18.3 build 26110902',
    })
    assert.equal(fresh.closest('[inert]'), null)
  })

  it('downloads a build that only downloads, and shows the installer link Install answers', async () => {
    const pending = held(200, {
      kind: 'download',
      url: '/install/abc/artifact',
    })
    const app = open(`/apps/7/branches/${KEY}?platform=android`, {
      [`${BRANCH}?platform=android`]: branch({
        builds: [build({ platform: 'android', format: 'apk' })],
      }),
      'POST /api/v2/catalog/builds/100/install': pending.reply,
    })
    const button = await screen.findByRole('button', {
      name: 'Install 4.18.3 build 26110902',
    })
    await act(async () => button.click())
    assert.equal(button.getAttribute('aria-busy'), 'true')
    pending.release()
    await until(() => app.left.length === 1, 'the download')
    assert.deepEqual(app.left, ['/install/abc/artifact'])
    await screen.findByText('Downloading 4.18.3')
    assert.equal(screen.queryByText(/Installation links last/), null)
    cleanup()
    // An install that answers the iOS installer's link.
    const expires = NOW + 3_600_000
    open(path, {
      [at]: branch({ builds: [build()] }),
      'POST /api/v2/catalog/builds/100/install': {
        kind: 'itms',
        url: 'itms-services://?action=download-manifest&url=y',
        expiresAt: expires,
      },
    })
    {
      const target = await screen.findByRole('button', {
        name: 'Install 4.18.3 build 26110902',
      })
      await act(async () => target.click())
    }
    await screen.findByRole('heading', { name: 'Install app' })
    screen.getByText(/Tap Install on iOS, then confirm the installation/)
    screen.getByText(/This installation link expires at /)
    assert.equal(
      screen
        .getByRole('link', { name: 'Install Team Station 4.18.3 on iOS' })
        .getAttribute('href'),
      'itms-services://?action=download-manifest&url=y',
    )
    cleanup()
    open(path, {
      [at]: branch({ builds: [build()] }),
      'POST /api/v2/catalog/builds/100/install': { kind: 'itms' },
    })
    {
      const target = await screen.findByRole('button', {
        name: 'Install 4.18.3 build 26110902',
      })
      await act(async () => target.click())
    }
    await screen.findByRole('heading', { name: 'Install app' })
    screen.getByText(NO_IOS_ADDRESS)
  })

  it('says why Install and Prepare were refused', async () => {
    const app = open(path, {
      [at]: branch({ builds: [build()] }),
      'POST /api/v2/catalog/builds/100/install': {
        status: 404,
        body: { error: 'Build unavailable' },
      },
    })
    {
      const target = await screen.findByRole('button', {
        name: 'Install 4.18.3 build 26110902',
      })
      await act(async () => target.click())
    }
    await screen.findByRole('heading', { name: 'Build unavailable' })
    app.node.set('POST /api/v2/catalog/builds/100/install', {
      kind: 'prepare',
    })
    await act(async () =>
      screen
        .getByRole('button', { name: 'Install 4.18.3 build 26110902' })
        .click(),
    )
    app.node.set('POST /api/v2/catalog/builds/100/prepare', {
      status: 403,
      body: { error: 'Tester access required' },
    })
    {
      const target = await screen.findByRole('button', {
        name: 'Prepare for this device',
      })
      await act(async () => target.click())
    }
    await screen.findByRole('heading', { name: 'Waiting for tester access' })
    await requested(app, 'POST /api/v2/catalog/builds/100/prepare')
  })

  it('says when the branch has no builds for the platform, or cannot be read', async () => {
    open(path, { [at]: branch() })
    await screen.findByRole('heading', { name: 'No iOS builds' })
    screen.getByText(/This branch has no retained builds/)
    cleanup()
    open(path, {
      [at]: { status: 404, body: { error: 'App unavailable' } },
    })
    await screen.findByRole('heading', { name: 'This app is unavailable' })
    cleanup()
    open('/apps/0/branches/x?platform=ios', {})
    await screen.findByRole('heading', { name: 'This app is unavailable' })
  })

  it('chooses each row’s control from the build, the device and the node', () => {
    const data = branch()
    assert.equal(actionFor(data, build(), KEY).kind, 'install')
    assert.deepEqual(
      actionFor(
        branch({ ios: { via: 'host', host: 'https://h' } }),
        build({ platform: 'android', format: 'apk' }),
        KEY,
      ),
      {
        kind: 'install',
        verb: 'Install',
        long: 'Install',
        icon: 'mobile_arrow_down',
      },
    )
    assert.equal(
      actionFor(branch({ ios: { via: 'none' } }), build(), KEY).kind,
      'disabled',
    )
  })

  it('names the run that published each build, in its row, its group and its labels', async () => {
    open(path, {
      [at]: branch({
        builds: [
          build({ id: 5, run: 'r1', variant: 'staging', runNumber: 77 }),
          build({ id: 6, run: 'r1', variant: '', runNumber: 77 }),
          build({
            id: 7,
            version: '4.18.0',
            buildNumber: '26110101',
            run: 'r2',
            runNumber: 512,
          }),
          // Uploaded without a run, or its run no longer held.
          build({ id: 8, version: '4.17.9', buildNumber: '26100101' }),
        ],
      }),
    })
    const group = await screen.findByRole('region', { name: /^4\.18\.3/ })
    assert.equal(text(group.querySelector('h2')!), '4.18.3 (26110902) · Run 77')
    assert.deepEqual(
      within(group)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
      [
        'Install 4.18.3 build 26110902 · Run 77 (Default)',
        'Install 4.18.3 build 26110902 · Run 77 (staging)',
      ],
    )
    const row = document.getElementById('build-7')!
    assert.equal(
      text(row.querySelector('.m-t-headline')!),
      '4.18.0 (26110101) · Run 512',
    )
    assert.equal(
      row.querySelector('.m-t-headline > .m-tertiary:last-child')?.textContent,
      ' · Run 512',
    )
    screen.getByRole('button', {
      name: 'Install 4.18.0 build 26110101 · Run 512',
    })
    const runless = document.getElementById('build-8')!
    assert.doesNotMatch(text(runless), /Run/)
    screen.getByRole('button', { name: 'Install 4.17.9 build 26100101' })
    // The group and the singles card are both children of the one builds swap.
    const swap = document.querySelector('.m-page > .m-resize > .m-swap')!
    assert.deepEqual(
      [...swap.querySelectorAll(':scope > .m-stale > section.m-card')].map(
        (card) => card.getAttribute('aria-label') ?? 'group',
      ),
      ['group', 'Builds'],
    )
  })

  it('grows the answer card in above the builds, swaps its kind in place, and collapses it on Back to builds', async () => {
    const app = open(path, {
      [at]: branch({
        builds: [
          build({ eligible: false }),
          build({ id: 101, eligible: false, version: '4.18.2' }),
        ],
      }),
      'POST /api/v2/catalog/builds/100/install': { kind: 'register' },
      'POST /api/v2/catalog/builds/101/install': {
        kind: 'prepare',
        buildId: 101,
      },
      'POST /api/v2/catalog/builds/101/prepare': { prepared: true },
    })
    const cardGrow = (): Element | null =>
      document.querySelector('.m-page > .m-grow:has(.m-catalog-result)')
    {
      const target = await screen.findByRole('button', {
        name: 'Register Device for 4.18.3 build 26110902',
      })
      await act(async () => target.click())
    }
    await screen.findByRole('heading', { name: 'Prepare your device' })
    const grow = cardGrow()!
    assert.equal(grow.hasAttribute('data-open'), true)
    assert.equal(grow.parentElement!.classList.contains('m-page'), true)
    const resize = grow.querySelector('.m-resize')!
    const registerSwap = resize.querySelector(':scope > .m-swap')!
    // Install on another row while the card shows: another kind, a new swap.
    await act(async () =>
      screen
        .getByRole('button', {
          name: 'Register Device for 4.18.2 build 26110902',
        })
        .click(),
    )
    await screen.findByText(/This build does not yet include your device/)
    assert.equal(grow.querySelector('.m-resize'), resize)
    const prepareSwap = resize.querySelector(':scope > .m-swap')!
    assert.notEqual(prepareSwap, registerSwap)
    await act(async () =>
      screen.getByRole('button', { name: 'Prepare for this device' }).click(),
    )
    await screen.findByRole('heading', { name: 'Preparing build' })
    assert.equal(cardGrow(), grow)
    assert.equal(grow.querySelector('.m-resize'), resize)
    const preparingSwap = resize.querySelector(':scope > .m-swap')!
    assert.notEqual(preparingSwap, prepareSwap)
    assert.match(text(preparingSwap), /Preparing build/)
    // A refused install's card, then Back to builds closes it.
    app.node.set('POST /api/v2/catalog/builds/100/install', {
      kind: 'register',
    })
    await act(async () =>
      screen
        .getByRole('button', {
          name: 'Register Device for 4.18.3 build 26110902',
        })
        .click(),
    )
    await screen.findByRole('heading', { name: 'Prepare your device' })
    await act(async () =>
      screen.getByRole('button', { name: 'Back to builds' }).click(),
    )
    const closed = document.querySelector(
      '.m-page > .m-grow:not(:has(.m-page__desc))',
    )
    assert.equal(closed, grow)
    assert.equal(grow.hasAttribute('data-open'), false)
    assert.equal(grow.querySelector('.m-catalog-result'), null)
  })

  it('cross-fades the other platform’s builds in a new swap once they arrive, and grows the iOS note only with iOS builds', async () => {
    let release: () => void = () => undefined
    open(`/apps/7/branches/${KEY}?platform=android`, {
      [`${BRANCH}?platform=android`]: branch({
        builds: [build({ platform: 'android', format: 'apk' })],
      }),
      [`${BRANCH}?platform=ios`]: async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return new Response(
          JSON.stringify(branch({ builds: [build({ id: 101 })] })),
          { status: 200 },
        )
      },
    })
    await screen.findByRole('button', { name: 'Install 4.18.3 build 26110902' })
    const note = (): Element =>
      document.querySelector('.m-page__heading > .m-grow')!
    assert.equal(note().hasAttribute('data-open'), false)
    assert.equal(note().querySelector('.m-page__desc'), null)
    const resize = document.querySelector('.m-page > .m-resize')!
    const android = resize.querySelector(':scope > .m-swap')!
    const platforms = screen.getByRole('navigation', { name: 'Build platform' })
    await act(async () =>
      within(platforms).getByRole('link', { name: /iOS/ }).click(),
    )
    await until(() => where.path.endsWith('?platform=ios'), 'iOS chosen')
    // Only stale yet: the same swap, dimmed.
    assert.equal(resize.querySelector(':scope > .m-swap'), android)
    await act(async () => release())
    await screen.findByText(/iOS builds · newest first/)
    assert.equal(document.querySelector('.m-page > .m-resize'), resize)
    const ios = resize.querySelector(':scope > .m-swap')!
    assert.notEqual(ios, android)
    assert.equal(note().hasAttribute('data-open'), true)
    const line = note().querySelector('p.m-page__desc')!
    assert.match(text(line), /Installation links last up to one hour/)
    // The description itself no longer holds the note.
    assert.doesNotMatch(
      text(document.querySelector('.m-page__heading > p.m-page__desc')!),
      /Installation links/,
    )
  })

  it('keeps the result for its platform only', async () => {
    open(path, {
      [at]: branch({ builds: [build({ eligible: false })] }),
      [`${BRANCH}?platform=android`]: branch(),
      'POST /api/v2/catalog/builds/100/install': { kind: 'register' },
    })
    {
      const target = await screen.findByRole('button', {
        name: 'Register Device for 4.18.3 build 26110902',
      })
      await act(async () => target.click())
    }
    await screen.findByRole('heading', { name: 'Prepare your device' })
    fireEvent.click(screen.getByRole('link', { name: /Android/ }))
    await screen.findByRole('heading', { name: 'No Android builds' })
    assert.equal(
      screen.queryByRole('heading', { name: 'Prepare your device' }),
      null,
    )
  })
})
