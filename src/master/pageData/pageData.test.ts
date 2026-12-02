import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import { MasterDatabase } from '../database.js'
import {
  artifactRunData,
  artifactsListData,
  newestCommits,
  projectRunsData,
} from './artifacts.js'
import { dashboardData } from './dashboard.js'
import { bytes, duration, escape, runName } from '../../shared/format.js'
import {
  approvalNotifications,
  approvalRolesFromGraph,
  notificationsFor,
} from './notifications.js'
import { search } from './search.js'
import type { Viewer, ViewerRole } from './viewer.js'

const NOW = Date.UTC(2026, 9, 21, 12)
const HOUR = 3_600_000
const SECRET = 'whsec-fixture-secret'
const CHANNEL_KEY = 'channel-key-fixture'
const TOKEN = 'stage-token-fixture'

const viewer = (
  role: ViewerRole,
  node: 'master' | 'host' = 'master',
): Viewer => ({ role, node })

/** Two projects with app IDs on three platforms, runs on several branches, builds and artifacts. */
function fixture(): DatabaseSync {
  const db = new MasterDatabase(new DatabaseSync(':memory:'), () => NOW).db
  const project = db.prepare(
    "INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,position,default_branch,webhook_secret,created_at) VALUES(?,?,?,?,'pipeline',3600,?,?,?,?)",
  )
  project.run(
    1,
    'phones',
    'Phones',
    'git@github.com:example/phones.git',
    0,
    'main',
    SECRET,
    NOW,
  )
  project.run(
    2,
    'desk',
    'Desk tools',
    'git@github.com:example/desk.git',
    1,
    'master',
    null,
    NOW,
  )
  const app = db.prepare(
    'INSERT INTO apps(id,slug,name,position,enabled) VALUES(?,?,?,?,1)',
  )
  app.run(1, 'app.example.phone', 'Phone', 0)
  app.run(2, 'app.example.watch', 'Watch', 1)
  app.run(3, 'app.example.desk', 'Desk', 2)
  const channel = db.prepare(
    "INSERT INTO channels(id,app_id,platform,channel_key,formats,enabled) VALUES(?,?,?,?,'[]',1)",
  )
  channel.run(1, 1, 'ios', CHANNEL_KEY)
  channel.run(2, 1, 'android', CHANNEL_KEY + '2')
  channel.run(3, 2, 'ios', CHANNEL_KEY + '3')
  channel.run(4, 3, 'macos', CHANNEL_KEY + '4')
  const owns = db.prepare(
    'INSERT INTO project_apps(app_id,project_id) VALUES(?,?)',
  )
  owns.run(1, 1)
  owns.run(2, 1)
  owns.run(3, 2)
  const job = db.prepare(
    "INSERT INTO jobs(id,project_id,workflow,number,branch,commit_sha,trigger,status,created,started,finished,request,token,description) VALUES(?,?,'build',?,?,?,'request',?,?,?,?,'{}',?,?)",
  )
  job.run(
    'run-1',
    1,
    1,
    'main',
    'a'.repeat(40),
    'succeeded',
    NOW - 30 * HOUR,
    NOW - 30 * HOUR,
    NOW - 29 * HOUR,
    `${TOKEN}-1`,
    'Version 1.0 (11)',
  )
  job.run(
    'run-2',
    1,
    2,
    'main',
    'b'.repeat(40),
    'failed',
    NOW - 5 * HOUR,
    NOW - 5 * HOUR,
    NOW - 4 * HOUR,
    `${TOKEN}-2`,
    null,
  )
  job.run(
    'run-3',
    1,
    3,
    'feature/login',
    'c'.repeat(40),
    'running',
    NOW - HOUR,
    NOW - HOUR,
    null,
    `${TOKEN}-3`,
    null,
  )
  job.run(
    'run-4',
    2,
    1,
    'master',
    'd'.repeat(40),
    'awaiting_approval',
    NOW - 2 * HOUR,
    NOW - 2 * HOUR,
    null,
    `${TOKEN}-4`,
    null,
  )
  const stage = db.prepare(
    'INSERT INTO job_stages(job_id,name,position,kind,status,started,finished,token) VALUES(?,?,?,?,?,?,?,?)',
  )
  stage.run(
    'run-1',
    'build',
    0,
    'stage',
    'succeeded',
    NOW - 30 * HOUR,
    NOW - 30 * HOUR + 600_000,
    null,
  )
  stage.run(
    'run-3',
    '@setup',
    0,
    'setup',
    'succeeded',
    NOW - HOUR,
    NOW - HOUR,
    null,
  )
  stage.run(
    'run-3',
    'build',
    1,
    'stage',
    'running',
    NOW - HOUR + 60_000,
    null,
    `${TOKEN}-stage`,
  )
  stage.run('run-3', 'publish', 2, 'stage', 'queued', null, null, null)
  stage.run(
    'run-4',
    'approve',
    0,
    'approval',
    'awaiting_approval',
    NOW - 2 * HOUR,
    null,
    null,
  )
  const build = db.prepare(
    "INSERT INTO builds(id,app_id,channel_id,platform,branch,commit_hash,version,build_number,bundle_id,format,digest,size,file_key,published_at,expires_at,state,changelog,source,custom_fields) VALUES(?,?,?,?,?,?,'1.0',?,?,?,?,?,?,?,?,'ready','','pipeline','{}')",
  )
  build.run(
    1,
    1,
    1,
    'ios',
    'main',
    'a'.repeat(40),
    '26102011',
    'app.example.phone',
    'ipa',
    'd1',
    2_000_000,
    'f1',
    NOW - 29 * HOUR,
    NOW + 1000 * HOUR,
  )
  build.run(
    2,
    1,
    2,
    'android',
    'main',
    'a'.repeat(40),
    '26102011',
    'app.example.phone',
    'apk',
    'd2',
    3_000_000,
    'f2',
    NOW - 29 * HOUR,
    NOW + 1000 * HOUR,
  )
  build.run(
    3,
    3,
    4,
    'macos',
    'master',
    'd'.repeat(40),
    '7',
    'app.example.desk',
    'dmg',
    'd3',
    5_000_000,
    'f3',
    NOW - 50 * HOUR,
    NOW + 1000 * HOUR,
  )
  db.prepare(
    "INSERT INTO run_artifacts(job_id,stage,name,kind,size,digest,storage_key,created_at,entry) VALUES('run-1','build','report','report',1000000,'x','storage-key-fixture',?, 'index.html'),('run-1','build','phone-dsyms','file',500000,'y','storage-key-2',?,NULL)",
  ).run(NOW, NOW)
  db.prepare(
    'INSERT INTO run_tests(job_id,stage,attempt,summary) VALUES(\'run-1\',\'build\',1,\'{"passed":12,"failed":1,"skipped":2,"failures":[]}\')',
  ).run()
  return db
}

describe('Page data', () => {
  it('U17.4 the dashboard: tiles, platform filters, project cards and the side column', () => {
    const db = fixture()
    const all = (): boolean => true
    const data = dashboardData({
      db,
      viewer: viewer('developer'),
      now: NOW,
      appVisible: all,
      nodes: [{ name: 'buildbox', status: 'busy', detail: 'mac' }],
      repositories: new Map([
        [1, { repository: 'git@github.com:example/phones.git', webhook: true }],
      ]),
    })
    assert.deepEqual(
      {
        projects: data.tiles.projects,
        apps: data.tiles.apps,
        rate: data.tiles.successRate,
        finished: data.tiles.finished,
        storage: data.tiles.storage,
      },
      { projects: 2, apps: 3, rate: 0.5, finished: 2, storage: 11_500_000 },
    )
    assert.deepEqual(data.counts, {
      all: 3,
      ios: 2,
      android: 1,
      macos: 1,
      windows: 0,
      tvos: 0,
    })
    const phones = data.projects[0]!
    assert.deepEqual(
      phones.runs.map((run) => [run.branch, run.number, run.status]),
      [
        ['feature/login', 3, 'running'],
        ['main', 2, 'failed'],
      ],
    )
    assert.equal(phones.latest?.commit, 'c'.repeat(40))
    assert.deepEqual(phones.apps[0]!.platforms, ['android', 'ios'])
    assert.deepEqual(phones.apps[0]!.builds, [
      { branch: 'main', buildNumber: '26102011', at: NOW - 29 * HOUR },
    ])
    // A newer variant never displaces its build as the branch's latest.
    db.prepare("UPDATE builds SET run='run-1' WHERE id=2").run()
    db.prepare(
      "INSERT INTO builds(id,app_id,channel_id,platform,branch,commit_hash,version,build_number,bundle_id,format,digest,size,file_key,published_at,expires_at,state,changelog,source,custom_fields,variant,run) VALUES(43,1,2,'android','main',?,'1.0','26102012','app.example.phone','apk','d43',1000,'f43',?,?,'ready','','pipeline','{}','arm64-v8a','run-1')",
    ).run('a'.repeat(40), NOW - HOUR, NOW + HOUR)
    const withVariant = dashboardData({
      db,
      viewer: viewer('developer'),
      now: NOW,
      appVisible: all,
      nodes: [],
      repositories: new Map(),
    })
    // Each build names its run and the run's status.
    assert.deepEqual(withVariant.projects[0]!.apps[0]!.builds, [
      {
        branch: 'main',
        buildNumber: '26102011',
        at: NOW - 29 * HOUR,
        run: 'run-1',
        status: 'succeeded',
      },
    ])
    assert(!withVariant.builds.some((build) => build.id === 43))
    // A run that published only named variants shows as its first by name,
    // as the branch page heads it, not as the one published first.
    db.prepare(
      "INSERT INTO builds(id,app_id,channel_id,platform,branch,commit_hash,version,build_number,bundle_id,format,digest,size,file_key,published_at,expires_at,state,changelog,source,custom_fields,variant,run) VALUES(?,1,2,'android','main',?,'1.0',?,'app.example.phone','apk',?,1000,?,?,?,'ready','','pipeline','{}',?,'run-2')",
    ).run(
      44,
      'b'.repeat(40),
      '26102013',
      'd44',
      'f44',
      NOW - 30 * 60_000,
      NOW + HOUR,
      'macos-arm64',
    )
    db.prepare(
      "INSERT INTO builds(id,app_id,channel_id,platform,branch,commit_hash,version,build_number,bundle_id,format,digest,size,file_key,published_at,expires_at,state,changelog,source,custom_fields,variant,run) VALUES(?,1,2,'android','main',?,'1.0',?,'app.example.phone','apk',?,1000,?,?,?,'ready','','pipeline','{}',?,'run-2')",
    ).run(
      45,
      'b'.repeat(40),
      '26102014',
      'd45',
      'f45',
      NOW - 30 * 60_000,
      NOW + HOUR,
      'linux-x64',
    )
    const onlyVariants = dashboardData({
      db,
      viewer: viewer('developer'),
      now: NOW,
      appVisible: all,
      nodes: [],
      repositories: new Map(),
    })
    assert.deepEqual(onlyVariants.projects[0]!.apps[0]!.builds, [
      {
        branch: 'main',
        buildNumber: '26102014',
        at: NOW - 30 * 60_000,
        run: 'run-2',
        status: 'failed',
      },
    ])
    assert.deepEqual(
      onlyVariants.builds
        .filter((build) => build.id === 44 || build.id === 45)
        .map((build) => build.id),
      [45],
    )
    // Byte order, not locale order: `Zed` leads `arm`, as on the branch page.
    db.prepare('DELETE FROM builds WHERE id IN (44,45)').run()
    const variantRow = db.prepare(
      "INSERT INTO builds(id,app_id,channel_id,platform,branch,commit_hash,version,build_number,bundle_id,format,digest,size,file_key,published_at,expires_at,state,changelog,source,custom_fields,variant,run) VALUES(?,1,2,'android','main',?,'1.0',?,'app.example.phone','apk',?,1000,?,?,?,'ready','','pipeline','{}',?,'run-3')",
    )
    variantRow.run(
      46,
      'c'.repeat(40),
      '26102015',
      'd46',
      'f46',
      NOW - 20 * 60_000,
      NOW + HOUR,
      'arm',
    )
    variantRow.run(
      47,
      'c'.repeat(40),
      '26102016',
      'd47',
      'f47',
      NOW - 20 * 60_000,
      NOW + HOUR,
      'Zed',
    )
    const mixedCase = dashboardData({
      db,
      viewer: viewer('developer'),
      now: NOW,
      appVisible: all,
      nodes: [],
      repositories: new Map(),
    })
    assert.deepEqual(mixedCase.projects[0]!.apps[0]!.builds, [
      {
        branch: 'main',
        buildNumber: '26102016',
        at: NOW - 20 * 60_000,
        run: 'run-3',
        status: 'running',
      },
    ])
    db.prepare('DELETE FROM builds WHERE id IN (46,47)').run()
    // The running stage shows its progress against its usual duration; setup and approvals are not queue entries.
    assert.deepEqual(
      data.queue.map((entry) => [
        entry.stage,
        entry.status,
        entry.progress != null,
      ]),
      [
        ['build', 'running', true],
        ['publish', 'queued', false],
      ],
    )
    assert.equal(data.builds[0]!.app, 'Phone')
    // The page draws these (src/web/pages/dashboard); the answer carries them.
    assert.equal(data.tiles.successRate, 0.5)
    assert.equal(data.counts.windows, 0)
    assert.deepEqual(data.nodes, [
      { name: 'buildbox', status: 'busy', detail: 'mac' },
    ])
    assert.deepEqual(data.projects[0]!.webhook, true)
    // A platform filter keeps the projects with an app on it.
    const mac = dashboardData(
      { db, viewer: viewer('developer'), now: NOW, appVisible: all },
      { platform: 'macos' },
    )
    assert.deepEqual(
      mac.projects.map((card) => card.slug),
      ['desk'],
    )
    assert.equal(mac.nodes, undefined)
    assert.deepEqual(mac.filter, { platform: 'macos' })
    const one = dashboardData(
      { db, viewer: viewer('developer'), now: NOW, appVisible: all },
      { project: 'desk', platform: 'ios' },
    )
    assert.deepEqual(one.projects, [])
    // A tester sees only the apps and builds shared with them.
    const tester = dashboardData({
      db,
      viewer: viewer('tester'),
      now: NOW,
      appVisible: (id) => id === 3,
    })
    assert.equal(tester.tiles.apps, 1)
    assert.deepEqual(
      tester.builds.map((build) => build.app),
      ['Desk'],
    )
    assert.deepEqual(
      tester.projects.find((card) => card.slug === 'phones')!.apps,
      [],
    )
    const empty = dashboardData({
      db: new MasterDatabase(new DatabaseSync(':memory:'), () => NOW).db,
      viewer: viewer('admin'),
      now: NOW,
      appVisible: all,
    })
    assert.equal(empty.tiles.finished, 0)
    assert.equal(empty.tiles.successRate, undefined)
    assert.deepEqual([empty.queue, empty.builds, empty.projects], [[], [], []])
    assert.equal(bytes(999), '999 B')
    assert.equal(bytes(2_500_000_000_000_000), '2500.0 TB')
  })

  it('M11 a project card: the header opens the project, each app ID row its page, and each branch’s latest build its run, push branches first, six then +N more', () => {
    const db = fixture()
    // Six more app IDs: Phones has eight.
    for (let n = 1; n <= 6; n++) {
      db.prepare(
        'INSERT INTO apps(id,slug,name,position,enabled) VALUES(?,?,?,?,1)',
      ).run(10 + n, `app.example.extra${n}`, `Extra ${n}`, 10 + n)
      db.prepare('INSERT INTO project_apps(app_id,project_id) VALUES(?,1)').run(
        10 + n,
      )
    }
    // Phone's latest build per branch: nine branches.
    db.prepare("UPDATE builds SET run='run-1' WHERE id=2").run()
    const build = db.prepare(
      "INSERT INTO builds(id,app_id,channel_id,platform,branch,commit_hash,version,build_number,bundle_id,format,digest,size,file_key,published_at,expires_at,state,changelog,source,custom_fields,variant,run) VALUES(?,1,2,'android',?,?,'1.0',?,'app.example.phone','apk',?,1000,?,?,?,'ready','','pipeline','{}','',?)",
    )
    const branches: Array<[string, number, string | null]> = [
      ['feature/login', 1, 'run-3'],
      ['release/2', 2, 'run-2'],
      ['topic/a', 3, 'gone'],
      ['topic/b', 4, 'run-1'],
      ['topic/c', 5, 'run-1'],
      ['topic/d', 6, 'run-1'],
      ['topic/e', 7, 'run-1'],
      ['release/1', 10, null],
    ]
    for (const [index, [branch, hours, run]] of branches.entries())
      build.run(
        60 + index,
        branch,
        'e'.repeat(40),
        `2610${60 + index}`,
        `d${60 + index}`,
        `f${60 + index}`,
        NOW - hours * HOUR,
        NOW + HOUR,
        run,
      )
    const data = dashboardData({
      db,
      viewer: viewer('developer'),
      now: NOW,
      appVisible: () => true,
      pinned: new Map([[1, ['main', 'release/*']]]),
    })
    const phones = data.projects.find((card) => card.slug === 'phones')!
    const phone = phones.apps.find((app) => app.slug === 'app.example.phone')!
    // The push branches first, in the trigger's order, then the newest.
    assert.deepEqual(
      phone.builds.map((entry) => [entry.branch, entry.run, entry.status]),
      [
        ['main', 'run-1', 'succeeded'],
        ['release/2', 'run-2', 'failed'],
        ['release/1', undefined, undefined],
        ['feature/login', 'run-3', 'running'],
        ['topic/a', 'gone', undefined],
        ['topic/b', 'run-1', 'succeeded'],
        ['topic/c', 'run-1', 'succeeded'],
        ['topic/d', 'run-1', 'succeeded'],
        ['topic/e', 'run-1', 'succeeded'],
      ],
    )
    // Each recent build carries the run that published it while that run is
    // kept: none for a build whose run is gone, or that names none.
    const runOf = db.prepare(
      'SELECT j.id AS run FROM builds b LEFT JOIN jobs j ON j.id=b.run WHERE b.id=?',
    )
    assert(data.builds.some((entry) => entry.run === 'run-3'))
    assert(data.builds.some((entry) => entry.branch === 'topic/a'))
    assert.equal(
      data.builds.find((entry) => entry.branch === 'topic/a')!.run,
      undefined,
      'its run is gone',
    )
    for (const entry of data.builds)
      assert.equal(
        entry.run,
        (runOf.get(entry.id) as { run: string | null }).run ?? undefined,
        String(entry.id),
      )
    // Without push branches, newest first.
    assert.deepEqual(
      dashboardData({
        db,
        viewer: viewer('developer'),
        now: NOW,
        appVisible: () => true,
      })
        .projects[0]!.apps[0]!.builds.slice(0, 3)
        .map((entry) => entry.branch),
      ['feature/login', 'release/2', 'topic/a'],
    )
    // Each build names its run (when it is known) for its chip to open.
    assert.deepEqual(
      phones.apps.map((app) => app.slug),
      [
        'app.example.phone',
        'app.example.watch',
        ...[1, 2, 3, 4, 5, 6].map((n) => `app.example.extra${n}`),
      ],
    )
    assert.equal(phone.branches, 9)
    assert.deepEqual(
      phones.apps.find((app) => app.slug === 'app.example.watch')!.builds,
      [],
    )
    // An app built on very many branches: the card reads only the newest
    // hundred, and its +N still counts them all (review 1.harness-review.7).
    const many = db.prepare(
      "INSERT INTO builds(id,app_id,channel_id,platform,branch,commit_hash,version,build_number,bundle_id,format,digest,size,file_key,published_at,expires_at,state,changelog,source,custom_fields) VALUES(?,1,2,'android',?,'c','1.0','1','app.example.phone','apk',?,1,?,?,?,'ready','','pipeline','{}')",
    )
    for (let n = 0; n < 110; n++)
      many.run(
        9000 + n,
        `many/${n}`,
        `dm${n}`,
        `fm${n}`,
        NOW - 10_000 + n,
        NOW + 86_400_000,
      )
    const wide = dashboardData({
      db,
      viewer: viewer('developer'),
      now: NOW,
      appVisible: () => true,
    })
    const busy = wide.projects
      .flatMap((project) => project.apps)
      .find((app) => app.slug === 'app.example.phone')!
    assert.equal(busy.builds.length, 100)
    assert.ok(busy.branches > 110)
    // A project whose app IDs the viewer may not see has none.
    assert.deepEqual(
      dashboardData({
        db: fixture(),
        viewer: viewer('developer'),
        now: NOW,
        appVisible: (id) => id === 3,
      }).projects.find((card) => card.slug === 'phones')!.apps,
      [],
    )
  })

  it('U17.5 search finds projects, app IDs, runs, commits and branches the viewer may see', () => {
    const db = fixture()
    const developer = {
      db,
      viewer: viewer('developer'),
      appVisible: (): boolean => true,
    }
    const find = (query: string): string[] =>
      search(developer, query).map((result) => `${result.kind}:${result.label}`)
    assert.deepEqual(find('phone'), ['project:Phones', 'app:app.example.phone'])
    assert.deepEqual(find('#2'), ['run:phones Run 2'])
    assert.deepEqual(find('run 2'), ['run:phones Run 2'])
    // Newest first.
    assert.deepEqual(find('1'), ['run:desk Run 1', 'run:phones Run 1'])
    assert.deepEqual(find('cccc'), ['commit:cccccccccccc'])
    assert.deepEqual(find('login'), ['branch:feature/login'])
    assert.deepEqual(find('   '), [])
    // LIKE wildcards are matched literally.
    assert.deepEqual(find('%'), [])
    assert.equal(search(developer, 'phone')[0]!.href, '/projects/phones')
    // An app ID opens its page in its project, on either node.
    assert.equal(
      search(developer, 'phone')[1]!.href,
      '/projects/phones/apps/app.example.phone',
    )
    assert.equal(search(developer, '#2')[0]!.href, '/runs/run-2')
    assert.equal(
      search({ ...developer, viewer: viewer('developer', 'host') }, 'watch')[0]!
        .href,
      '/projects/phones/apps/app.example.watch',
    )
    // A tester finds the app IDs shared with them, each opening Install
    // apps, and no projects, which have no pages for testers on either node.
    const tester = {
      db,
      viewer: viewer('tester', 'host'),
      appVisible: (id: number): boolean => id === 3,
    }
    assert.deepEqual(
      search(tester, 'desk').map((result) => [result.kind, result.href]),
      [['app', '/apps/3']],
    )
    assert.deepEqual(
      search({ ...tester, viewer: viewer('tester', 'master') }, 'desk').map(
        (result) => [result.kind, result.href],
      ),
      [['app', '/apps/3']],
    )
    assert.deepEqual(search(tester, 'phone'), [])
    assert.deepEqual(search(tester, '#1'), [])
    assert.deepEqual(search(tester, 'dddd'), [])
    assert.deepEqual(search(tester, 'master'), [])
  })

  it('U17.6 secrets never render, and notifications are only for the viewer’s role', () => {
    const db = fixture()
    // What the dashboard and Artifacts answer, as the pages read it.
    const source = {
      db,
      viewer: viewer('admin'),
      now: NOW,
      appVisible: (): boolean => true,
    }
    const html = [
      JSON.stringify(dashboardData(source)),
      JSON.stringify(
        artifactsListData(
          { ...source, artifactBase: 'https://builds.example.test' },
          {},
        ),
      ),
      JSON.stringify(artifactRunData({ ...source, artifactBase: '' }, 'run-1')),
      JSON.stringify(
        search({ db, viewer: viewer('admin'), appVisible: () => true }, 'a'),
      ),
    ].join('')
    for (const secret of [SECRET, CHANNEL_KEY, TOKEN, 'storage-key'])
      assert(!html.includes(secret), secret)
    const approvals = (who: Viewer, roles?: ViewerRole[]): string[] =>
      approvalNotifications(db, who, () => roles).map((item) => item.text)
    assert.deepEqual(approvals(viewer('manager')), [
      'desk Run 1 (master) waits for your approval at approve',
    ])
    assert.deepEqual(approvals(viewer('developer')), [])
    assert.deepEqual(approvals(viewer('developer'), ['developer']).length, 1)
    // Administrators may decide any approval.
    assert.deepEqual(approvals(viewer('admin'), ['tester']).length, 1)
    const notices = ['This master is not backed up']
    assert.deepEqual(
      notificationsFor(viewer('manager'), [], notices).map((item) => item.text),
      notices,
    )
    assert.deepEqual(notificationsFor(viewer('developer'), [], notices), [])
    assert.deepEqual(notificationsFor(viewer('admin', 'host'), [], notices), [])
    const graph = JSON.stringify({
      workflows: [
        {
          name: 'build',
          stages: [{ name: 'approve', approval: { roles: ['developer'] } }],
        },
      ],
    })
    assert.deepEqual(approvalRolesFromGraph(graph, 'build', 'approve'), [
      'developer',
    ])
    assert.equal(approvalRolesFromGraph(graph, 'build', 'other'), undefined)
    assert.equal(approvalRolesFromGraph(null, 'build', 'approve'), undefined)
    assert.equal(approvalRolesFromGraph('{', 'build', 'approve'), undefined)
  })

  it('shows artifacts by run, with tests, published builds and links to the report viewer', () => {
    const db = fixture()
    const source = {
      db,
      viewer: viewer('developer', 'host'),
      now: NOW,
      appVisible: (): boolean => true,
      artifactBase: '',
    }
    // A variant this run published, and a build another run made of the same commit.
    const variant = db.prepare(
      "INSERT INTO builds(id,app_id,channel_id,platform,branch,commit_hash,version,build_number,bundle_id,format,digest,size,file_key,published_at,expires_at,state,changelog,source,custom_fields,variant,run) VALUES(?,1,2,'android','main',?,'1.0',?,'app.example.phone','apk',?,1000,?,?,?,'ready','','pipeline','{}',?,?)",
    )
    variant.run(
      41,
      'a'.repeat(40),
      '26102013',
      'd41',
      'f41',
      NOW,
      NOW + HOUR,
      'arm64-v8a',
      'run-1',
    )
    variant.run(
      42,
      'a'.repeat(40),
      '26102014',
      'd42',
      'f42',
      NOW,
      NOW + HOUR,
      '',
      'run-other',
    )
    const run = artifactRunData(source, 'run-1')!
    // This run's variant, and the build of its commit made before builds named their run.
    const published = run.builds.map(
      (build) => `${build.buildNumber} ${build.variant}`,
    )
    assert(published.includes('26102013 arm64-v8a'))
    assert(published.includes('26102011 '))
    assert(!published.some((build) => build.startsWith('26102014')))
    assert.equal(run.builds[0]!.appId, 1)
    assert.deepEqual(run.run.project, { slug: 'phones', name: 'Phones' })
    assert.equal(run.run.number, 1)
    assert.deepEqual(
      run.tests.map((entry) => entry.passed),
      [12],
    )
    // Saved artifacts on the host's own origin, a report with its viewer.
    const report = run.artifacts.find((entry) => entry.kind === 'report')!
    assert.equal(report.viewUrl, '/runs/run-1/artifacts/report/view')
    assert(
      run.artifacts.some(
        (entry) => entry.url === '/runs/run-1/artifacts/phone-dsyms',
      ),
    )
    const running = artifactRunData(source, 'run-3')!
    assert.deepEqual([running.artifacts, running.builds], [[], []])
    assert.equal(artifactRunData(source, 'none'), undefined)
    const list = artifactsListData(source, {
      project: 'phones',
      branch: 'main',
    })
    assert.deepEqual(list.project, { slug: 'phones', name: 'Phones' })
    assert.equal(list.branch, 'main')
    // The filters' options: every project, and the project's branches, newest run first.
    assert.deepEqual(
      list.projects.map((project) => project.slug),
      ['phones', 'desk'],
    )
    assert.equal(list.branches[0], 'feature/login')
    assert(list.branches.includes('main'))
    assert.deepEqual(artifactsListData(source, {}).branches, [])
    // A project it does not know keeps its slug and has no runs.
    const nothing = artifactsListData(source, { project: 'nothing' })
    assert.deepEqual(nothing.project, { slug: 'nothing', name: 'nothing' })
    assert.deepEqual(nothing.runs, [])
    // A branch alone narrows every project.
    assert(
      artifactsListData(source, { branch: 'feature/login' }).runs.every(
        (entry) => entry.branch === 'feature/login',
      ),
    )
    const main = list.runs.find((entry) => entry.builds === 3)!
    assert.deepEqual(main.artifacts, { count: 2, size: 1_500_000 })
    assert.deepEqual(main.buildNumbers, ['26102011', '26102013'])
    assert(list.runs.every((entry) => entry.branch === 'main'))
    const master = artifactRunData(
      { ...source, artifactBase: 'https://builds.example.test' },
      'run-1',
    )!
    assert.equal(master.artifactOrigin, 'https://builds.example.test')
    assert.equal(
      master.artifacts.find((entry) => entry.kind === 'report')!.viewUrl,
      'https://builds.example.test/runs/run-1/artifacts/report/view',
    )
  })

  it('M2 lists the Runs and builds tab’s branches, push trigger’s first, and the selected one’s runs with version, build number and start', () => {
    const db = fixture()
    db.prepare(
      "INSERT INTO jobs(id,project_id,workflow,number,branch,commit_sha,trigger,status,created,request,token) VALUES('run-5',1,'nightly',1,'old/branch',NULL,'schedule','queued',?,'{}','t5')",
    ).run(NOW - 40 * HOUR)
    db.prepare(
      "INSERT INTO jobs(id,project_id,workflow,number,branch,commit_sha,trigger,status,created,request,token) VALUES('run-6',1,'@discover',1,'wizard',NULL,'request','succeeded',?,'{}','t6')",
    ).run(NOW)
    const source = {
      db,
      viewer: viewer('developer'),
      now: NOW,
      appVisible: (): boolean => true,
      artifactBase: '',
      reserved: (run: string): string | undefined =>
        run === 'run-2' ? '26110201' : undefined,
    }
    const pinned = ['develop', 'main', 'feature/*', 'release/*']
    const all = projectRunsData(source, 'phones', { pinned })
    assert.deepEqual(
      all.branches.map((entry) => [entry.branch, entry.pinned, entry.at]),
      [
        ['develop', true, undefined],
        ['main', true, NOW - 5 * HOUR],
        ['feature/login', true, NOW - HOUR],
        ['old/branch', false, NOW - 40 * HOUR],
      ],
    )
    assert.deepEqual(
      all.runs.map((run) => [run.id, run.version, run.buildNumber, run.at]),
      [
        ['run-3', '', '', NOW - HOUR],
        ['run-2', '', '26110201', NOW - 5 * HOUR],
        ['run-1', '1.0', '26102011', NOW - 30 * HOUR],
        ['run-5', '', '', NOW - 40 * HOUR],
      ],
    )
    // Fifty runs by default; a limit answers the newest that many and
    // whether older runs are left.
    assert.equal(all.more, false)
    const two = projectRunsData(source, 'phones', { pinned, limit: 2 })
    assert.deepEqual(
      two.runs.map((run) => run.id),
      ['run-3', 'run-2'],
    )
    assert.equal(two.more, true)
    const four = projectRunsData(source, 'phones', { pinned, limit: 4 })
    assert.equal(four.runs.length, 4)
    assert.equal(four.more, false)
    // A run's workflow and branch come with it, for its row.
    assert.deepEqual(
      all.runs
        .filter((run) => run.id === 'run-5')
        .map((run) => [run.number, run.workflow, run.branch, run.status]),
      [[1, 'nightly', 'old/branch', 'queued']],
    )
    const main = projectRunsData(source, 'phones', {
      branch: 'main',
      pinned: [],
    })
    assert.deepEqual(
      main.branches.map((entry) => entry.branch),
      ['feature/login', 'main', 'old/branch'],
    )
    // With no pinned branches there is no pinned group.
    assert(main.branches.every((entry) => !entry.pinned))
    assert.deepEqual(
      main.runs.map((run) => run.id),
      ['run-2', 'run-1'],
    )
    assert.equal(main.more, false)
    // A scoped key's branches and runs are only those its scopes cover,
    // a page still as long as asked.
    const scoped = {
      ...source,
      covers: (target: { project: string; branch: string }): boolean =>
        target.project === 'phones' &&
        ['develop', 'main'].includes(target.branch),
    }
    const covered = projectRunsData(scoped, 'phones', { pinned })
    assert.deepEqual(
      covered.branches.map((entry) => entry.branch),
      ['develop', 'main'],
    )
    assert.deepEqual(
      covered.runs.map((run) => run.id),
      ['run-2', 'run-1'],
    )
    const one = projectRunsData(scoped, 'phones', { pinned, limit: 1 })
    assert.deepEqual(
      [one.runs.map((run) => run.id), one.more],
      [['run-2'], true],
    )
  })

  it('lists each commit once, from its newest run on a branch a scoped key covers', () => {
    const runs = [
      { sha: 'a', branch: 'main' },
      { sha: 'b', branch: 'release/1' },
      { sha: 'a', branch: 'release/1' },
      { sha: 'b', branch: 'release/2' },
    ]
    assert.deepEqual(
      newestCommits(runs, (branch) => branch.startsWith('release/')),
      [
        { sha: 'b', branch: 'release/1' },
        { sha: 'a', branch: 'release/1' },
      ],
    )
    assert.equal(
      newestCommits(
        Array.from({ length: 40 }, (_, i) => ({ sha: `${i}`, branch: 'main' })),
        () => true,
      ).length,
      30,
    )
  })

  it('formats durations, names runs and escapes text', () => {
    assert.equal(
      escape(`<a href="x">'&`),
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;',
    )
    assert.deepEqual(
      [
        duration(-5),
        duration(59_000),
        duration(125_000),
        duration(2 * HOUR + 60_000),
      ],
      ['0s', '59s', '2m 5s', '2h 1m'],
    )
    assert.deepEqual(
      [runName('build', 12), runName('release', 3)],
      ['Run 12', 'Run 3 · release'],
    )
  })
})
