import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { WebSocket } from 'ws'
import { NODE_MONITOR } from '../node/nodeMonitor.js'
import type { RunningNode } from '../node/serve.js'
import {
  asAccountInfo,
  asArtifactRunDetail,
  asArtifactsList,
  asBuildViews,
  asDashboardData,
  asLayout,
  asMasonfileCommits,
  asMasonfileText,
  asNotifications,
  asProjectApp,
  asProjectOverview,
  asProjectRuns,
  asQueue,
  asRunGraph,
  asRunPage,
  asSearchResults,
  asStatusInfo,
} from '../shared/api/index.js'
import { asNodeView } from '../shared/api/admin.js'
import { NODE_CARDS_PATH } from '../shared/api/nodes.js'
import type { LiveFrame } from '../shared/live.js'
import type { Permission, Role } from '../shared/permissions.js'
import { FakeLiveSource } from '../test/fakeLiveSource.js'
import { proofLog } from '../test/proofLog.js'
import {
  ALPHA,
  BETA,
  readFixture,
  shape,
  type ReadFixture,
  type Reply,
  type Who,
} from '../test/readFixture.js'
import { LiveSession, masterLiveSource } from './live.js'
import type { LoadHistory } from './loadHistory.js'
import { backupNotice } from './reads.js'
import { masonfileTooLarge } from './scheduler.js'
import { localOperator } from './roles.js'

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'reads-'))

const roles: Role[] = ['tester', 'developer', 'manager', 'admin']

describe('Master web API: the pages’ reads', function () {
  this.timeout(300_000)
  let f: ReadFixture
  let master: RunningNode
  const as = (role: Role): Who => f.on('master', role)
  const get = async (route: string, who: Who): Promise<Reply> =>
    await f.request(master, 'GET', route, who)
  /** Which roles a route answers 200 for, and the status the others get. */
  const matrix = async (
    route: string,
    allowed: Role[],
    refused = 403,
  ): Promise<void> => {
    for (const role of roles) {
      const reply = await get(route, as(role))
      assert.equal(
        reply.status,
        allowed.includes(role) ? 200 : refused,
        `${role} ${route}: ${reply.text}`,
      )
    }
    assert.equal((await get(route, {})).status, 401, `${route} unsigned`)
  }

  before(async () => {
    f = await readFixture(root())
    master = f.c.master
  })
  after(async () => {
    await f?.c.close()
  })

  it('GET /api/v2/status: the workers and the banners, for everyone signed in', async () => {
    await matrix('/api/v2/status', roles)
    const admin = shape(
      asStatusInfo,
      (await get('/api/v2/status', as('admin'))).json,
    )
    assert.equal(admin.node, 'master')
    assert.deepEqual(admin.cluster, { idle: 1, total: 1, healthy: true })
    assert.deepEqual(admin.banners[0], {
      kind: 'testEndpoints',
      text: 'Test endpoints are enabled on this Mason node.',
    })
    const notice = backupNotice(master.master!, {
      role: 'admin',
      accountId: f.people.admin,
      label: 'admin',
    })
    assert.equal(
      admin.banners.find((banner) => banner.kind === 'backup')?.text,
      notice,
    )
    // The backup reminder is for those who may configure backups.
    const tester = (await get('/api/v2/status', as('tester'))).json
    assert.equal(
      tester.banners.some(
        (banner: { kind: string }) => banner.kind === 'backup',
      ),
      false,
    )
    assert.equal(
      (await get('/api/v2/status', { key: f.keys.developer })).status,
      200,
    )
    // The cluster's workers and banners are not about one project.
    for (const key of [f.keys.scoped, f.keys.release])
      assert.equal((await get('/api/v2/status', { key })).status, 403)
  })

  it('U3 GET /api/v2/status: the budget threshold passed, for managers and administrators alone', async () => {
    const { pools } = master.master!
    const level = async (role: Role): Promise<unknown> =>
      shape(asStatusInfo, (await get('/api/v2/status', as(role))).json)
        .cloudBudget
    assert.equal(await level('admin'), undefined)
    const before = pools.budgetLevel
    pools.budgetLevel = (): 95 => 95
    try {
      assert.deepEqual(await Promise.all(roles.map(level)), [
        undefined,
        undefined,
        95,
        95,
      ])
    } finally {
      pools.budgetLevel = before
    }
  })

  it('U3 GET /api/v2/status: that the spend is not read yet, for the same viewers, and only while no level is known', async () => {
    const { pools } = master.master!
    const pending = async (role: Role): Promise<unknown> =>
      shape(asStatusInfo, (await get('/api/v2/status', as(role))).json)
        .cloudBudgetPending
    const { budgetLevel, budgetPending } = pools
    try {
      pools.budgetLevel = (): undefined => undefined
      pools.budgetPending = (): boolean => true
      assert.deepEqual(await Promise.all(roles.map(pending)), [
        undefined,
        undefined,
        true,
        true,
      ])
      pools.budgetPending = (): boolean => false
      assert.equal(await pending('admin'), undefined)
      // A $0 budget is spent before any pass.
      pools.budgetPending = (): boolean => true
      pools.budgetLevel = (): 100 => 100
      assert.equal(await pending('admin'), undefined)
    } finally {
      Object.assign(pools, { budgetLevel, budgetPending })
    }
  })

  it('U3 U6 GET /api/v2/nodes?brief=1&history=1, which the Nodes page polls, leaves out the software log and the package list and has the last hour of load', async () => {
    const { nodeMonitors, registry, nodeStates, scheduler } = master.master!
    const { fingerprint } = registry
      .list()
      .find((node) => node.role === 'worker')!
    const stored = scheduler.inventoryOf(fingerprint)!
    const apt = Array.from({ length: 3_000 }, (_, n) => `lib-package-${n}`)
    const reconciled = nodeStates.methods().events!['node.reconciled']!
    const link = registry.link(fingerprint)!
    reconciled(
      {
        inventory: {
          ...stored,
          system: { ...stored.system, apt, runtimes: [], launches: {} },
        },
        log: 'x'.repeat(64 * 1024),
      },
      link,
    )
    try {
      const nodeAt = async (route: string): Promise<Reply['json']> => {
        const reply = await get(route, as('manager'))
        assert.equal(reply.status, 200, reply.text)
        return reply.json.find(
          (node: { fingerprint: string }) => node.fingerprint === fingerprint,
        )
      }
      const whole = await nodeAt('/api/v2/nodes')
      assert.equal(whole.reconcile.log.length, 64 * 1024)
      assert.deepEqual(whole.inventory.system.apt, apt)
      assert.equal('history' in whole, false)
      // A full hour, whatever its own monitor said before.
      const { hours } = nodeMonitors as unknown as { hours: LoadHistory }
      hours.delete(fingerprint)
      for (let n = 29; n >= 0; n--)
        void nodeMonitors.methods().events![NODE_MONITOR]!(
          {
            ageMs: n * 120_000,
            cpuPercent: 38.123,
            cpuPeakPercent: 61,
            load: [1.9, 2.8, 2.4],
            memoryUsedBytes: 1,
            memoryTotalBytes: 3,
            diskUsedBytes: 1,
            diskTotalBytes: 2,
            receivedKbps: 123_456.78,
            sentKbps: 987_654.32,
          },
          link,
        )
      const brief = await nodeAt(NODE_CARDS_PATH)
      const size = JSON.stringify(brief).length
      assert(size < 8 * 1024, `${size} bytes`)
      const { history } = asNodeView(brief)
      assert.equal(history!.length, 30)
      assert.deepEqual(history![0]!.slice(1), [38.1, 33.3, 123456.8, 987654.3])
      assert(Math.abs(history![0]![0] - 3480) < 60, String(history![0]))
      delete brief.history
      // Each part is asked for apart.
      assert.equal('history' in (await nodeAt('/api/v2/nodes?brief=1')), false)
      const asked = await nodeAt('/api/v2/nodes?history=1')
      assert.equal(asked.history.length, 30)
      assert.equal(asked.reconcile.log.length, 64 * 1024)
      const { reconcile, ...rest } = whole
      assert(reconcile != null)
      delete rest.inventory.system
      // The master's own worker may say how busy it is between the two reads.
      delete rest.monitor
      delete brief.monitor
      assert.deepEqual(brief, rest, 'and nothing else')
      await matrix(NODE_CARDS_PATH, ['manager', 'admin'])
      const wrong = await get('/api/v2/nodes?brief=yes', as('admin'))
      assert.equal(wrong.status, 400)
      assert.equal(wrong.json.error, 'brief is 1 or absent')
      for (const query of ['history=yes', 'history=', 'history=1&history=1']) {
        const refused = await get(`/api/v2/nodes?brief=1&${query}`, as('admin'))
        assert.equal(refused.status, 400, query)
        assert.equal(refused.json.error, 'history is 1 or absent')
      }
    } finally {
      reconciled({ inventory: stored, log: '' }, link)
    }
  })

  it('GET /api/v2/notifications: the approvals a person may decide, and the master’s notices for managers', async () => {
    await matrix('/api/v2/notifications', roles)
    const manager = shape(
      asNotifications,
      (await get('/api/v2/notifications', as('manager'))).json,
    )
    assert.equal(manager[0]!.kind, 'approval')
    assert.match(
      manager[0]!.text,
      /^reads .* \(release\) waits for your approval at approve$/,
    )
    assert.equal(manager[0]!.href, `/runs/${f.runs.waiting}`)
    assert.deepEqual(
      manager.slice(1),
      master.master!.notices().map((text) => ({ kind: 'notice', text })),
    )
    // The approval names managers (and administrators decide every one).
    for (const role of ['tester', 'developer'] as const)
      assert.deepEqual(
        (await get('/api/v2/notifications', as(role))).json,
        [],
        role,
      )
    // The master's notices are about the whole cluster, so a scoped key is
    // refused, even one scoped to the waiting run's project.
    assert.equal(
      (await get('/api/v2/notifications', { key: f.keys.manager })).status,
      200,
    )
    for (const key of [f.keys.scoped, f.keys.release])
      assert.equal((await get('/api/v2/notifications', { key })).status, 403)
  })

  it('GET /api/v2/search: projects, app IDs, runs and branches within what the person may see', async () => {
    await matrix('/api/v2/search?q=reads', roles)
    const developer = shape(
      asSearchResults,
      (await get('/api/v2/search?q=reads', as('developer'))).json,
    )
    assert.deepEqual(developer[0], {
      kind: 'project',
      label: 'Reads',
      detail: 'reads',
      href: '/projects/reads',
    })
    const tester = (await get('/api/v2/search?q=example', as('tester'))).json
    assert.deepEqual(
      tester.map((result: { label: string }) => result.label),
      [ALPHA],
    )
    assert.match(tester[0].href, /^\/apps\/\d+$/)
    assert.deepEqual((await get('/api/v2/search', as('admin'))).json, [])
    assert.equal(
      (await get('/api/v2/search?q=reads', { key: f.keys.scoped })).status,
      403,
    )
  })

  it('GET /api/v2/dashboard: everything Projects & apps shows, with the master’s workers', async () => {
    await matrix('/api/v2/dashboard', ['developer', 'manager', 'admin'])
    const data = shape(
      asDashboardData,
      (await get('/api/v2/dashboard', as('developer'))).json,
    )
    assert.equal(data.counts.android >= 1, true)
    const card = data.projects.find((project) => project.slug === 'reads')!
    assert.equal(card.slug, 'reads')
    assert.equal(card.repository != null, true)
    assert.deepEqual(
      card.apps.map((app) => [app.slug, app.builds.map((b) => b.buildNumber)]),
      [
        [ALPHA, ['7']],
        [BETA, []],
      ],
    )
    assert.equal(data.nodes!.length, 1)
    assert.equal(data.nodes![0]!.status, 'idle')
    const filtered = (
      await get('/api/v2/dashboard?platform=ios&project=reads', as('admin'))
    ).json
    assert.deepEqual(filtered.filter, { platform: 'ios', project: 'reads' })
    assert.equal(
      (await get('/api/v2/dashboard', { key: f.keys.developer })).status,
      200,
    )
    assert.equal(
      (await get('/api/v2/dashboard', { key: f.keys.scoped })).status,
      403,
    )
  })

  it('U7 the shell’s status tells administrators alone why the Apple ID needs a sign-in, managers have it in their notifications, and no node lists it', async () => {
    const { apple, keys, registry, scheduler, settings } = master.master!
    const noticeFor = async (
      who: Who,
      node: RunningNode = master,
    ): Promise<string | undefined> => {
      const reply = await f.request(node, 'GET', '/api/v2/status', who)
      assert.equal(reply.status, 200, reply.text)
      return shape(asStatusInfo, reply.json).appleNotice
    }
    /** Whether the bell of someone of this role has the notice. */
    const bellHas = async (
      role: 'manager' | 'admin',
      notice: string,
    ): Promise<boolean> =>
      shape(
        asNotifications,
        (await get('/api/v2/notifications', as(role))).json,
      ).some(({ kind, text }) => kind === 'notice' && text === notice)
    const { fingerprint } = registry
      .list()
      .find((node) => node.role === 'worker')!
    const own = { id: 'android', title: 'Accept the licences', done: false }
    const reconciled =
      master.master!.nodeStates.methods().events!['node.reconciled']!
    const link = registry.link(fingerprint)!
    const stored = scheduler.inventoryOf(fingerprint)!
    /** What each node's page lists, in full and as the Nodes page reads it. */
    const listed = async (): Promise<string[]> => {
      const ids: string[] = []
      for (const route of ['/api/v2/nodes', NODE_CARDS_PATH])
        for (const node of (await get(route, as('admin'))).json)
          for (const item of node.checklist) ids.push(item.id)
      return ids
    }
    const signedOut = apple.status.bind(apple)
    assert.equal(signedOut().appleId, undefined)
    const key = (permissions?: Permission[]): Who => ({
      key: keys.create(localOperator, {
        role: 'admin',
        name: `apple ${permissions?.join() ?? 'all'}`,
        ...(permissions == null ? {} : { permissions }),
      }).token,
    })
    const whole = key()
    const without = key(['builds.read'])
    reconciled({ inventory: { ...stored, checklist: [own] }, log: '' }, link)
    try {
      // Never signed in, and no node type wants an Xcode: nothing to do.
      assert.equal(await noticeFor(as('admin')), undefined)
      await settings.set(localOperator, 'nodeTypes', {
        'mac-xcode': { software: { xcode: ['26.1'], xcodeDefault: '26.1' } },
      })
      const appleId = 'builds@example.com'
      const states: Array<[ReturnType<typeof signedOut>, string]> = [
        [
          { state: 'signedOut' },
          'Sign in to an Apple ID for Xcode downloads: run mason apple sign-in on the master',
        ],
        ...(
          [
            ['expired', `The Apple ID session for ${appleId} has lapsed`],
            ['needsCode', `Apple asks for a two-factor code for ${appleId}`],
            ['failed', `Apple refused the sign-in for ${appleId}`],
          ] as const
        ).map(([state, notice]): [ReturnType<typeof signedOut>, string] => [
          { appleId, state, notice },
          notice,
        ]),
      ]
      for (const [status, notice] of states) {
        apple.status = (): typeof status => status
        assert.equal(await noticeFor(as('admin')), notice, status.state)
        assert.equal(await noticeFor(whole), notice, status.state)
        for (const who of [as('manager'), as('developer'), without])
          assert.equal(await noticeFor(who), undefined, status.state)
        for (const role of ['manager', 'admin'] as const)
          assert.equal(await bellHas(role, notice), true, status.state)
        assert.equal(await noticeFor(f.on('host', 'admin'), f.host), undefined)
        assert.deepEqual(await listed(), ['android', 'android'], status.state)
      }
      apple.status = (): ReturnType<typeof signedOut> => ({
        appleId,
        state: 'signedIn',
      })
      assert.equal(await noticeFor(as('admin')), undefined)
      for (const [, notice] of states)
        assert.equal(await bellHas('manager', notice), false)
      // /live says so to an open page as it changes, with no run to change.
      const sent: Array<string | undefined> = []
      const session = new LiveSession(
        masterLiveSource(master.master!),
        () => ({ role: 'admin', label: 'test' }),
        {
          send: (text): void => {
            const { event, data } = JSON.parse(text) as LiveFrame
            assert.equal(event, 'status')
            sent.push(shape(asStatusInfo, data).appleNotice)
          },
          close: (): void => undefined,
        },
      )
      try {
        session.receive(JSON.stringify({ subscribe: 'status', key: 'shell' }))
        assert.deepEqual(sent, [undefined])
        const signedIn = apple.status
        const [lapsed, notice] = states[1]!
        apple.status = (): typeof lapsed => lapsed
        await f.c.until(() => sent.length > 1, 5000, 'the warning')
        apple.status = signedIn
        await f.c.until(() => sent.length > 2, 5000, 'its end')
        assert.deepEqual(sent, [undefined, notice, undefined])
      } finally {
        session.end()
      }
    } finally {
      apple.status = signedOut
      await settings.set(localOperator, 'nodeTypes', {})
      reconciled({ inventory: stored, log: '' }, link)
    }
  })

  it('GET /api/v2/queue: the running and queued stages, within a key’s scopes', async () => {
    await matrix('/api/v2/queue', ['developer', 'manager', 'admin'])
    // The release run's stage after its approval waits in the queue.
    const queue = shape(
      asQueue,
      (await get('/api/v2/queue', as('developer'))).json,
    )
    assert.deepEqual(
      queue.map((entry) => [entry.job, entry.stage, entry.status]),
      [[f.runs.waiting, 'ship', 'queued']],
    )
    assert.deepEqual(
      (await get('/api/v2/queue', { key: f.keys.scoped })).json,
      [],
    )
  })

  it('GET /api/v2/artifacts: the latest runs with their build numbers and saved artifacts', async () => {
    await matrix('/api/v2/artifacts', ['developer', 'manager', 'admin'])
    const list = shape(
      asArtifactsList,
      (
        await get(
          '/api/v2/artifacts?project=reads&branch=master',
          as('developer'),
        )
      ).json,
    )
    assert.deepEqual(list.project, { slug: 'reads', name: 'Reads' })
    assert.equal(list.branch, 'master')
    const row = list.runs.find((run) => run.id === f.runs.built)!
    assert.deepEqual(
      [row.buildNumbers, row.builds, row.artifacts, row.project],
      [['7'], 1, { count: 1, size: 42 }, { slug: 'reads', name: 'Reads' }],
    )
    // The filters' options: every project, and the narrowed one's branches.
    assert(list.branches.includes('master'))
    const all = (await get('/api/v2/artifacts', as('admin'))).json
    assert(all.projects.some((p: { slug: string }) => p.slug === 'reads'))
    assert.deepEqual(all.branches, [])
    assert.deepEqual(
      all.runs.map((run: { id: string }) => run.id).sort(),
      [f.runs.built, f.runs.waiting].sort(),
    )
    // A key scoped elsewhere reads its own projects only.
    assert.equal(
      (await get('/api/v2/artifacts?project=reads', { key: f.keys.scoped }))
        .status,
      403,
    )
    assert.deepEqual(
      (await get('/api/v2/artifacts?project=elsewhere', { key: f.keys.scoped }))
        .json.runs,
      [],
    )
    const scoped = (
      await get('/api/v2/artifacts?project=elsewhere', { key: f.keys.scoped })
    ).json
    assert(!scoped.projects.some((p: { slug: string }) => p.slug === 'reads'))
  })

  it('GET /api/v2/artifacts/runs/:id: stages, tests, published builds and saved artifacts at the host’s origin', async () => {
    const route = `/api/v2/artifacts/runs/${f.runs.built}`
    await matrix(route, ['developer', 'manager', 'admin'])
    const detail = shape(
      asArtifactRunDetail,
      (await get(route, as('developer'))).json,
    )
    const hostOrigin = f.origin(f.host)
    assert.equal(detail.artifactOrigin, hostOrigin)
    assert.equal(detail.run.id, f.runs.built)
    assert.deepEqual(
      detail.stages.map((stage) => [stage.name, stage.status]),
      [['compile', 'succeeded']],
    )
    assert.deepEqual(detail.tests, [
      { stage: 'compile', passed: 3, failed: 1, skipped: 2 },
    ])
    assert.deepEqual(
      detail.builds.map((build) => [build.id, build.app, build.buildNumber]),
      [[f.build, 'Alpha', '7']],
    )
    const base = `${hostOrigin}/runs/${f.runs.built}/artifacts/report.html`
    assert.deepEqual(
      [detail.artifacts[0]!.url, detail.artifacts[0]!.viewUrl],
      [base, `${base}/view`],
    )
    assert.equal(
      (await get('/api/v2/artifacts/runs/nope', as('developer'))).status,
      404,
    )
    assert.equal((await get(route, { key: f.keys.scoped })).status, 403)
  })

  it('GET /api/v2/runs/:id?include=…: the run page in one request; without include, the run as before', async () => {
    const route = `/api/v2/runs/${f.runs.built}?include=graph,steps,history,details`
    await matrix(route, ['developer', 'manager', 'admin'])
    const page = shape(asRunPage, (await get(route, as('developer'))).json)
    assert.deepEqual(
      [page.id, page.workflow, page.branch, page.status, page.project],
      [
        f.runs.built,
        'build',
        'master',
        'succeeded',
        {
          slug: 'reads',
          name: 'Reads',
          apps: [
            { bundleId: ALPHA, name: 'Alpha' },
            { bundleId: BETA, name: 'Beta' },
          ],
        },
      ],
    )
    // Requested with no app ID: the Masonfile decided.
    assert.equal('appId' in page, false)
    shape(asRunGraph, page.graph)
    shape(asLayout, page.layout)
    assert.deepEqual(
      page.graph!.stages.map((stage) => stage.name),
      ['compile'],
    )
    assert.equal(
      page.layout!.bubbles.find((bubble) => bubble.name === 'compile')!.status,
      'succeeded',
    )
    // Every stage's steps, with where their lines are in its log.
    assert.equal(Array.isArray(page.steps), true)
    assert.deepEqual(
      page.history!.map((entry) => entry.id),
      [f.runs.built],
    )
    assert.equal(page.details!.trigger, 'request')
    assert.equal(page.details!.repository != null, true)
    assert.deepEqual(page.details!.nodes, [page.stages[0]!.node])
    // Each saved artifact downloads from the host's origin.
    assert.deepEqual(
      page.artifacts.map(({ url, ...rest }) => ({
        ...rest,
        url: url.replace(/^https?:\/\/[^/]+/, ''),
      })),
      [
        {
          stage: 'compile',
          name: 'report.html',
          kind: 'report',
          size: 42,
          url: `/runs/${f.runs.built}/artifacts/report.html`,
        },
      ],
    )
    // Only the parts asked for.
    const bare = (
      await get(`/api/v2/runs/${f.runs.built}?include=`, as('developer'))
    ).json
    assert.deepEqual(
      ['graph', 'layout', 'steps', 'history', 'details'].filter(
        (part) => part in bare,
      ),
      [],
    )
    // A run at its approval: who decides it, and where it waits.
    const waiting = (
      await get(`/api/v2/runs/${f.runs.waiting}?include=graph`, as('developer'))
    ).json
    assert.deepEqual(waiting.graph.approvals.approve.roles, ['manager'])
    assert.equal(
      waiting.layout.bubbles.find(
        (bubble: { name: string }) => bubble.name === 'approve',
      ).status,
      'awaiting_approval',
    )
    const bad = await get(
      `/api/v2/runs/${f.runs.built}?include=graph,everything`,
      as('developer'),
    )
    assert.equal(bad.status, 400)
    assert.match(bad.json.error, /not everything/)
    assert.equal(
      (await get('/api/v2/runs/nope?include=graph', as('developer'))).status,
      404,
    )
    // Without include, the answer API clients already read.
    const plain = (await get(`/api/v2/runs/${f.runs.built}`, as('developer')))
      .json
    assert.equal(plain.stages[0].display, 'succeeded')
    assert.equal(plain.layout, undefined)
  })

  it('GET /api/v2/projects/:slug/overview: details, sequences and what the person may seed', async () => {
    const route = '/api/v2/projects/reads/overview'
    await matrix(route, ['developer', 'manager', 'admin'])
    const developer = shape(
      asProjectOverview,
      (await get(route, as('developer'))).json,
    )
    assert.deepEqual(
      [developer.slug, developer.name, developer.canSeed, developer.secrets],
      ['reads', 'Reads', false, true],
    )
    assert.deepEqual(developer.appNames, [
      { bundleId: ALPHA, name: 'Alpha' },
      { bundleId: BETA, name: 'Beta' },
    ])
    assert.deepEqual(
      developer.buildNumbers.map((sequence) => [sequence.key, sequence.apps]),
      [[ALPHA, [BETA]]],
    )
    assert.equal((await get(route, as('manager'))).json.canSeed, true)
    // The workflows of the Masonfile the latest run recorded, with their
    // parameters, for Request run.
    assert.deepEqual(
      developer.workflows?.map((workflow) => workflow.name),
      ['build', 'release'],
    )
    assert.deepEqual(developer.workflows?.[0]?.params, {})
    assert.equal(
      (await get('/api/v2/projects/nope/overview', as('admin'))).status,
      404,
    )
    assert.equal((await get(route, { key: f.keys.scoped })).status, 403)
    // A project no run has recorded a Masonfile for has none to offer.
    const m = master.master!
    m.saveProject(localOperator, 'unrun', {
      name: 'Unrun',
      repository: 'https://github.com/fixtures/unrun',
    })
    try {
      const unrun = shape(
        asProjectOverview,
        (await get('/api/v2/projects/unrun/overview', as('developer'))).json,
      )
      assert.equal('workflows' in unrun, false)
    } finally {
      m.projects.remove(localOperator, 'unrun')
    }
  })

  it('GET /api/v2/projects/:slug/runs: branches, pinned first, and runs with build numbers, for the project or an app ID', async () => {
    const route = '/api/v2/projects/reads/runs'
    await matrix(route, ['developer', 'manager', 'admin'])
    const runs = shape(asProjectRuns, (await get(route, as('developer'))).json)
    assert.deepEqual(
      runs.branches.map((branch) => branch.branch),
      ['release', 'master'],
    )
    const row = runs.runs.find((run) => run.id === f.runs.built)!
    // The number the run reserved from its sequence, else what it published.
    assert.equal(row.version, '1.2')
    assert.equal(
      row.buildNumber,
      (
        await get(
          `/api/v2/runs/${f.runs.built}?include=details`,
          as('developer'),
        )
      ).json.details.buildNumber ?? '7',
    )
    const one = (await get(`${route}?branch=master&app=${ALPHA}`, as('admin')))
      .json
    assert.deepEqual(one.app, {
      id: one.app.id,
      bundleId: ALPHA,
      name: 'Alpha',
      platforms: one.app.platforms,
    })
    assert.deepEqual([...one.app.platforms].sort(), ['android', 'ios'])
    assert.equal(one.branch, 'master')
    assert.deepEqual(
      one.runs.map((run: { id: string }) => run.id),
      [f.runs.built],
    )
    assert.equal(
      (await get(`${route}?app=com.example.none`, as('admin'))).status,
      404,
    )
    // Fifty runs by default; a limit answers the newest that many and
    // whether older runs are left.
    assert.equal(runs.more, false)
    const newest = shape(
      asProjectRuns,
      (await get(`${route}?limit=1`, as('developer'))).json,
    )
    assert.deepEqual(
      newest.runs.map((run) => run.id),
      [runs.runs[0]!.id],
    )
    assert.equal(newest.more, true)
    const every = (await get(`${route}?limit=500`, as('developer'))).json
    assert.equal(every.runs.length, runs.runs.length)
    assert.equal(every.more, false)
    for (const limit of ['0', '501', '1.5', 'ten', '-1']) {
      const refused = await get(`${route}?limit=${limit}`, as('developer'))
      assert.equal(refused.status, 400, `limit=${limit}: ${refused.text}`)
      assert.equal(refused.json.error, 'limit is a whole number from 1 to 500')
    }
  })

  it('GET /api/v2/projects/:slug/apps/:appId: the app ID, its sequence and the app IDs sharing it', async () => {
    const route = `/api/v2/projects/reads/apps/${BETA}`
    await matrix(route, ['developer', 'manager', 'admin'])
    const beta = shape(asProjectApp, (await get(route, as('manager'))).json)
    assert.deepEqual(
      [beta.app.bundleId, beta.sequence?.key, beta.shared, beta.canSeed],
      [BETA, ALPHA, [ALPHA], true],
    )
    assert.deepEqual(beta.defaultScheme, { format: 'N', scope: 'app' })
    const alpha = (
      await get(`/api/v2/projects/reads/apps/${ALPHA}`, as('developer'))
    ).json
    assert.deepEqual([alpha.shared, alpha.canSeed], [[BETA], false])
    assert.equal(
      (await get('/api/v2/projects/reads/apps/com.example.none', as('admin')))
        .status,
      404,
    )
  })

  it('GET /api/v2/projects/:slug/masonfile(/commits): the kept copy first, then the mirror', async () => {
    await matrix('/api/v2/projects/reads/masonfile/commits', [
      'developer',
      'manager',
      'admin',
    ])
    const commits = shape(
      asMasonfileCommits,
      (await get('/api/v2/projects/reads/masonfile/commits', as('developer')))
        .json,
    )
    assert.deepEqual(
      commits.map((commit) => commit.branch),
      ['release', 'master'],
    )
    const sha = commits[1]!.sha
    const read = async (): Promise<Reply> =>
      await get(
        `/api/v2/projects/reads/masonfile?commit=${sha}`,
        as('developer'),
      )
    // Without a commit, the newest run's.
    assert.equal(
      (await get('/api/v2/projects/reads/masonfile', as('developer'))).json
        .commit,
      commits[0]!.sha,
    )
    const kept = shape(asMasonfileText, (await read()).json)
    assert.deepEqual([kept.commit, kept.file], [sha, 'Masonfile.ts'])
    assert.match(kept.text, /ctx\.log\.info\('compiled'\)/)
    const db = master.master!.database.db
    const key = `${master.master!.projects.get('reads').id}:${sha}`
    const original = String(
      db.prepare('SELECT text FROM masonfiles WHERE key=?').get(key)!.text,
    )
    try {
      // The kept copy wins over the mirror.
      db.prepare('UPDATE masonfiles SET text=? WHERE key=?').run('// kept', key)
      assert.equal((await read()).json.text, '// kept')
      // One too large to keep is read from the mirror.
      db.prepare('UPDATE masonfiles SET text=? WHERE key=?').run(
        masonfileTooLarge('Masonfile.ts'),
        key,
      )
      assert.equal((await read()).json.text, original)
    } finally {
      db.prepare('UPDATE masonfiles SET text=? WHERE key=?').run(original, key)
    }
    const missing = await get(
      `/api/v2/projects/reads/masonfile?commit=${'0'.repeat(40)}`,
      as('developer'),
    )
    assert.equal(missing.status, 404, missing.text)
    assert.equal(
      (await get('/api/v2/projects/nope/masonfile', as('developer'))).status,
      404,
    )
    // A script project has no Masonfile, and one with no run no commit yet.
    master.master!.saveProject(localOperator, 'scripted', {
      repository: 'https://github.com/example/scripted',
      format: 'script',
      script: { platforms: ['android'] },
    })
    master.master!.saveProject(localOperator, 'unbuilt', {
      repository: 'https://github.com/example/unbuilt',
    })
    for (const [slug, error] of [
      ['scripted', 'This project builds from a script; it has no Masonfile.'],
      ['unbuilt', 'No run has a commit yet.'],
    ] as const) {
      const reply = await get(
        `/api/v2/projects/${slug}/masonfile`,
        as('developer'),
      )
      assert.deepEqual([reply.status, reply.json], [404, { error }])
    }
  })

  it('U13.26i GET /api/v2/projects/:slug/masonfile with no kept copy reads the file the commit has from the mirror', async () => {
    const runtime = master.master!
    const db = runtime.database.db
    const read = async (slug: string, commit: string): Promise<Reply> =>
      await get(
        `/api/v2/projects/${slug}/masonfile?commit=${commit}`,
        as('developer'),
      )
    // The copy a run kept, and the same text once a restore has left it out.
    const commits = (
      await get('/api/v2/projects/reads/masonfile/commits', as('developer'))
    ).json as Array<{ sha: string; branch: string }>
    const built = commits.find((commit) => commit.branch === 'master')!.sha
    const before = (await read('reads', built)).json
    const key = `${runtime.projects.get('reads').id}:${built}`
    const row = db.prepare('SELECT * FROM masonfiles WHERE key=?').get(key)!
    db.prepare('DELETE FROM masonfiles WHERE key=?').run(key)
    try {
      assert.deepEqual((await read('reads', built)).json, before)
    } finally {
      db.prepare(
        `INSERT INTO masonfiles(${Object.keys(row).join(',')}) VALUES(${Object.keys(
          row,
        )
          .map(() => '?')
          .join(',')})`,
      ).run(...Object.values(row))
    }

    const repo = f.c.repo('fixtures/names')
    const js = repo.commit({ 'Masonfile.js': '// js' })
    const both = repo.commit({ 'Masonfile.ts': '// ts' })
    const neither = repo.commit({
      'Masonfile.ts': null,
      'Masonfile.js': null,
      'ci/build.ts': '// entry',
    })
    for (const [slug, entrypoint] of [
      ['named', undefined],
      ['entered', 'ci/build.ts'],
    ] as const)
      runtime.saveProject(localOperator, slug, {
        repository: repo.url,
        rules: [{ pattern: '**', mode: 'request' }],
        ...(entrypoint == null ? {} : { entrypoint }),
      })
    for (const [slug, commit, file, text] of [
      ['named', js, 'Masonfile.js', '// js'],
      ['named', both, 'Masonfile.ts', '// ts'],
      ['entered', neither, 'ci/build.ts', '// entry'],
    ] as const) {
      const reply = await read(slug, commit)
      assert.deepEqual(shape(asMasonfileText, reply.json), {
        commit,
        file,
        text,
      })
    }
    for (const [slug, commit, error] of [
      [
        'named',
        neither,
        'Neither Masonfile.ts nor Masonfile.js is in that commit.',
      ],
      ['entered', js, 'ci/build.ts is not in that commit.'],
    ] as const) {
      const reply = await read(slug, commit)
      assert.deepEqual([reply.status, reply.json], [404, { error }])
    }
    // A commit the mirror cannot fetch says so, not that it has no Masonfile.
    const unknown = await read('named', '0'.repeat(40))
    assert.equal(unknown.status, 404)
    assert.doesNotMatch(unknown.json.error, /is(?: not)? in that commit/)
  })

  it('GET /api/v2/account: the person’s own record; a key has none', async () => {
    await matrix('/api/v2/account', roles)
    const account = shape(
      asAccountInfo,
      (await get('/api/v2/account', as('developer'))).json,
    )
    assert.deepEqual(account, {
      id: f.people.developer,
      name: 'Read developer',
      role: 'developer',
      password: false,
      emails: [{ email: 'read.developer@example.test', confirmed: true }],
      editable: true,
      passwordHere: true,
    })
    assert.deepEqual(
      (await get('/api/v2/account', { key: f.keys.developer })).json,
      { error: 'Sign in: an API key has no account' },
    )
  })

  it('GET /api/v2/builds?run=: the builds one run published', async () => {
    const mine = shape(
      asBuildViews,
      (await get(`/api/v2/builds?run=${f.runs.built}`, as('developer'))).json,
    )
    assert.deepEqual(
      mine.map((build) => [build.id, build.run]),
      [[f.build, f.runs.built]],
    )
    assert.deepEqual(
      (await get(`/api/v2/builds?run=${f.runs.waiting}`, as('developer'))).json,
      [],
    )
    // The tester sees alpha's build through her group.
    assert.equal(
      (await get(`/api/v2/builds?run=${f.runs.built}`, as('tester'))).json
        .length,
      1,
    )
  })

  it('GET /api/v2/projects/:slug/runs?app=: a run requested for the app ID whose workflow numbers it, never one that failed the check or builds nothing; by graph_apps, not graph JSON', async () => {
    const A = 'com.example.appids.a'
    const B = 'com.example.appids.b'
    const { c } = f
    const repo = c.repo('fixtures/appids')
    repo.commit({
      'Masonfile.ts': `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.workflow('build', { triggers: [{ request: true }] }, (w) => {
    w.stage('compile', { on: 'master', publishes: ['${A}'], buildNumbers: ['${B}'], run: quick })
  })
  m.workflow('onlya', { triggers: [{ request: true }] }, (w) => {
    w.stage('compile', { on: 'master', publishes: ['${A}'], run: quick })
  })
  m.workflow('release', { triggers: [{ request: true }] }, (w) => {
    w.stage('ship', { on: 'master', run: quick })
  })
}
export async function quick(ctx: Stage) {}
`,
    })
    const main = master.master!
    main.saveProject(localOperator, 'appids', {
      repository: repo.url,
      format: 'pipeline',
      rules: [{ pattern: 'master', mode: 'request' }],
      apps: [A, B].map((bundleId) => ({
        bundleId,
        name: bundleId,
        platforms: ['android'],
      })),
    })
    const run = async (
      body: Record<string, unknown>,
      status: string,
    ): Promise<string> => {
      const created = await c.api('POST', '/api/v2/runs', {
        project: 'appids',
        branch: 'master',
        ...body,
      })
      assert.equal(created.status, 202, created.text)
      const id = String(created.json.id)
      await c.until(
        () =>
          (main.run(id) as { status: string }).status === status || undefined,
        120_000,
        `${JSON.stringify(body)} to be ${status}`,
      )
      return id
    }
    const forB = await run({ workflow: 'build', appId: B }, 'succeeded')
    const plain = await run({ workflow: 'build' }, 'succeeded')
    const failed = await run({ workflow: 'onlya', appId: B }, 'failed')
    const release = await run({ workflow: 'release', appId: B }, 'succeeded')
    const listed = async (app: string): Promise<string[]> =>
      shape(
        asProjectRuns,
        (await get(`/api/v2/projects/appids/runs?app=${app}`, as('admin')))
          .json,
      ).runs.map((entry) => entry.id)
    const expected = {
      [B]: [forB],
      [A]: [plain, forB],
    }
    assert.deepEqual(await listed(B), expected[B])
    assert.deepEqual(await listed(A), expected[A])
    assert(![failed, release].some((id) => expected[B].includes(id)))
    // The master answers from graph_apps: graph JSON it cannot read changes nothing.
    main.database.db
      .prepare(
        "UPDATE graphs SET graph='not json' WHERE project_id=(SELECT id FROM projects WHERE slug='appids')",
      )
      .run()
    assert.deepEqual(await listed(B), expected[B])
    assert.deepEqual(await listed(A), expected[A])
  })

  it('/live status: the shell’s workers and banners for anyone signed in, a run’s status unchanged', async () => {
    const url = master.web!.url.replace(/^https:\/\/[^:]+:/, 'wss://127.0.0.1:')
    const session = as('tester') as { cookie: string }
    const ws = new WebSocket(`${url}/live`, {
      headers: {
        cookie: session.cookie,
        origin: master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:'),
      },
      rejectUnauthorized: false,
    })
    await new Promise((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    const frames: LiveFrame[] = []
    ws.on('message', (data) => {
      frames.push(JSON.parse(String(data)) as LiveFrame)
    })
    ws.send(JSON.stringify({ subscribe: 'status', key: 'shell' }))
    ws.send(
      JSON.stringify({ subscribe: 'status', run: f.runs.built, key: 'run' }),
    )
    await f.c.until(() => frames.length >= 2, 5000, 'two frames')
    ws.close()
    proofLog(
      'WS master/live {subscribe:status} (tester session)',
      JSON.stringify(frames),
    )
    const shell = frames.find((frame) => frame.key === 'shell')!
    assert.equal(shell.event, 'status')
    assert.deepEqual(shape(asStatusInfo, shell.data).cluster, {
      idle: 1,
      total: 1,
      healthy: true,
    })
    // A tester may not read runs: the run's status is refused as before.
    const run = frames.find((frame) => frame.key === 'run')!
    assert.equal(run.event, 'error')
  })
})

describe('Live shell status', () => {
  const open = (
    source: FakeLiveSource,
  ): { session: LiveSession; frames: LiveFrame[]; closed: number[] } => {
    const frames: LiveFrame[] = []
    const closed: number[] = []
    const viewer = { role: 'developer' as const, label: 'test' }
    let signedIn = true
    const session = new LiveSession(
      source,
      () => (signedIn ? viewer : undefined),
      {
        send: (text): void => {
          frames.push(JSON.parse(text) as LiveFrame)
        },
        close: (code): void => {
          closed.push(code)
          signedIn = false
        },
      },
    )
    return { session, frames, closed }
  }

  it('sends the status when it changes: on a run’s change and on the clock; one without a status refuses', async function () {
    this.timeout(10_000)
    const source = new FakeLiveSource(
      mkdtempSync(
        path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'shell-'),
      ),
    )
    const none = open(source)
    none.session.receive(JSON.stringify({ subscribe: 'status' }))
    assert.deepEqual(none.frames, [
      {
        key: 'status',
        event: 'error',
        data: { error: 'This node has no status to follow' },
      },
    ])
    none.session.end()
    let idle = 1
    const status = (): {
      node: 'master'
      cluster: { idle: number; total: number; healthy: boolean }
      banners: []
    } => ({
      node: 'master',
      cluster: { idle, total: 2, healthy: true },
      banners: [],
    })
    const withStatus = Object.assign(source, { status })
    const { session, frames, closed } = open(withStatus)
    session.receive(JSON.stringify({ subscribe: 'status', key: 'a' }))
    session.receive(JSON.stringify({ subscribe: 'status', key: 'b' }))
    assert.deepEqual(
      frames.map((frame) => [frame.key, frame.event]),
      [
        ['a', 'status'],
        ['b', 'status'],
      ],
    )
    // A log line changes nothing; a run's change does.
    source.notify({ kind: 'log', run: 'r', stage: 's' })
    idle = 2
    source.notify({ kind: 'log', run: 'r', stage: 's' })
    assert.equal(frames.length, 2)
    source.notify({ kind: 'run', run: 'r' })
    assert.equal(frames.length, 4)
    // Unchanged, nothing more; changed, on the next tick.
    source.notify({ kind: 'run', run: 'r' })
    assert.equal(frames.length, 4)
    session.receive(JSON.stringify({ unsubscribe: 'b' }))
    idle = 0
    await new Promise((resolve) => setTimeout(resolve, 2200))
    assert.deepEqual(
      frames
        .slice(4)
        .map((frame) => [
          frame.key,
          (frame.data as { cluster: { idle: number } }).cluster.idle,
        ]),
      [['a', 0]],
    )
    // A viewer who signed out is closed at the next change.
    session.receive(JSON.stringify({ subscribe: 'queue', key: 'q' }))
    closed.push(0)
    session.end()
    session.receive(JSON.stringify({ unsubscribe: 'a' }))
    assert.deepEqual(closed, [0])
  })
})
