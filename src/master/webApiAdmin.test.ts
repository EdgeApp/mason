import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { branchKey } from '../catalog/platform.js'
import { DEVICE_COOKIE } from '../devices/store.js'
import type { RunningNode } from '../node/serve.js'
import {
  asAppData,
  asAppItems,
  asAppleSigning,
  asAppsData,
  asBranchData,
  asCloudBudget,
  asCloudDomains,
  asCompleteData,
  asDevicesData,
  asGroupDetail,
  asInstallAnswer,
  asNodeViews,
  asPrepareAnswer,
  asRegistrationAnswer,
  asSecretsBackups,
} from '../shared/api/index.js'
import type { Role } from '../shared/permissions.js'
import {
  ALPHA,
  MASTER_ORIGIN,
  readFixture,
  shape,
  type ReadFixture,
  type Reply,
  type Who,
} from '../test/readFixture.js'
import { budgetSpent, monthStart, type ChargedRow } from './machines/spend.js'
import { localOperator } from './roles.js'

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'admin-'))

const roles: Role[] = ['tester', 'developer', 'manager', 'admin']

describe('Master web API: administration, Install apps and Devices', function () {
  this.timeout(300_000)
  let f: ReadFixture
  let master: RunningNode
  const as = (role: Role): Who => f.on('master', role)
  const get = async (route: string, who: Who): Promise<Reply> =>
    await f.request(master, 'GET', route, who)
  const post = async (
    route: string,
    who: Who,
    body: unknown = {},
  ): Promise<Reply> => await f.request(master, 'POST', route, who, body)
  const matrix = async (route: string, allowed: Role[]): Promise<void> => {
    for (const role of roles) {
      const reply = await get(route, as(role))
      assert.equal(
        reply.status,
        allowed.includes(role) ? 200 : 403,
        `${role} ${route}: ${reply.text}`,
      )
    }
    assert.equal((await get(route, {})).status, 401)
  }

  before(async () => {
    f = await readFixture(root())
    master = f.c.master
  })
  after(async () => {
    await f?.c.close()
  })

  it('GET /api/v2/nodes: each node busy, idle or offline, with its running stage', async () => {
    await matrix('/api/v2/nodes', ['manager', 'admin'])
    const nodes = asNodeViews((await get('/api/v2/nodes', as('manager'))).json)
    assert.deepEqual(nodes.map((node) => [node.role, node.status]).sort(), [
      ['host', 'idle'],
      ['worker', 'idle'],
    ])
    assert.equal(
      nodes.every((node) => node.stage === undefined),
      true,
    )
    // A worker holding a running stage names it.
    const worker = nodes.find((node) => node.role === 'worker')!
    const db = master.master!.database.db
    db.prepare(
      "UPDATE job_stages SET status='running',worker=? WHERE job_id=? AND name='compile'",
    ).run(worker.fingerprint, f.runs.built)
    try {
      const busy = (await get('/api/v2/nodes', as('admin'))).json.find(
        (node: { role: string }) => node.role === 'worker',
      )
      assert.equal(busy.stage, `${f.runs.built} compile`)
    } finally {
      db.prepare(
        "UPDATE job_stages SET status='succeeded' WHERE job_id=? AND name='compile'",
      ).run(f.runs.built)
    }
    assert.equal(
      (await get('/api/v2/nodes', { key: f.keys.manager })).status,
      200,
    )
  })

  it('GET /api/v2/cloud/budget and …/accounts/:id/domains; the accounts list says which an administrator keyed', async () => {
    await matrix('/api/v2/cloud/budget', ['manager', 'admin'])
    const none = { dollars: 0, minutes: 0, sessions: 0, running: 0 }
    const budget = shape(
      asCloudBudget,
      (await get('/api/v2/cloud/budget', as('manager'))).json,
    )
    assert.deepEqual(
      { ...budget, spent: undefined },
      {
        monthly: 200,
        spent: undefined,
        pools: 0,
        testMachines: 0,
        testStorage: 0,
        addressPairs: 0,
        byAccount: {},
        deviceFarm: { ...none, byAccount: {} },
      },
    )
    assert.equal(typeof budget.spent, 'number')
    // A Device Farm session this month: its dollars and minutes, by account.
    const db = master.master!.database.db
    db.prepare(
      "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,released_at,metered_minutes,total_minutes,price_per_minute) VALUES('arn:admin-budget','df','df-1','Google Pixel 8','ANDROID',?,?,2,3,0.25)",
    ).run(Date.now() - 300_000, Date.now() - 60_000)
    try {
      const farm = shape(
        asCloudBudget,
        (await get('/api/v2/cloud/budget', as('admin'))).json,
      ).deviceFarm!
      assert.deepEqual(farm, {
        dollars: 0.5,
        minutes: 2,
        sessions: 1,
        running: 0,
        byAccount: {
          df: {
            dollars: 0.5,
            minutes: 2,
            sessions: 1,
            running: 0,
            monthlyBudget: null,
          },
        },
      })
    } finally {
      db.prepare(
        "DELETE FROM device_farm_sessions WHERE ref='arn:admin-budget'",
      ).run()
    }
    await master.master!.settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'mac',
          name: 'Macs',
          provider: 'nomac',
          key: 'nmk_' + 'a'.repeat(24),
        },
      ],
    })
    await matrix('/api/v2/cloud/accounts/mac/domains', ['manager', 'admin'])
    // NoMac has no DNS: no domains.
    assert.deepEqual(
      shape(
        asCloudDomains,
        (await get('/api/v2/cloud/accounts/mac/domains', as('admin'))).json,
      ),
      [],
    )
    assert.equal(
      (await get('/api/v2/cloud/accounts/none/domains', as('admin'))).status,
      404,
    )
    const accounts = (await get('/api/v2/cloud/accounts', as('manager'))).json
    assert.deepEqual(
      accounts.map((account: { id: string; adminKeyed: boolean }) => [
        account.id,
        account.adminKeyed,
      ]),
      [['mac', true]],
    )
  })

  it('GET /api/v2/cloud/budget counts snapshot storage in its testMachines share, and the budget notice shows with only a snapshot', async () => {
    const runtime = master.master!
    const db = runtime.database.db
    const now = runtime.database.now()
    // 1 TB stored since a minute ago (or the month's start), on no account.
    const completed = Math.max(now - 60_000, monthStart(now))
    db.prepare(
      `INSERT INTO test_snapshots(id,name,machine,creator,provider,provider_id,provider_name,os,version,arch,size,region,size_gb,mode,state,created_at,completed_at,expires_at)
       VALUES('ts-budgetaaaa','budget','tm-budgetaaaa','key:k1','digitalocean','1','mason-tm-x-ts-budgetaaaa','ubuntu','24.04','x64','s','nyc3',1000,'live','available',?,?,?)`,
    ).run(completed, completed, now + 3_600_000)
    try {
      assert.equal(
        db.prepare('SELECT COUNT(*) AS n FROM test_machines').get()!.n,
        0,
      )
      const budget = shape(
        asCloudBudget,
        (await get('/api/v2/cloud/budget', as('manager'))).json,
      )
      assert(budget.testMachines! > 0, JSON.stringify(budget))
      assert.equal(budget.testMachines, budget.spent)
      // No pool and no test machine: the snapshot alone shows the notice.
      await runtime.settings.set(localOperator, 'cloud', {
        monthlyBudget: 0.0001,
        pools: [],
      })
      await runtime.pools.tick()
      assert.equal(
        runtime.pools.notice(),
        budgetSpent(0.0001, runtime.database.now()),
      )
    } finally {
      db.prepare("DELETE FROM test_snapshots WHERE id='ts-budgetaaaa'").run()
      await runtime.settings.set(localOperator, 'cloud', {
        monthlyBudget: 200,
        pools: [],
      })
      await runtime.pools.tick()
    }
  })

  it('U3.10 GET /api/v2/cloud/budget: every kind’s share, and pending only while a reservation is live', async () => {
    const runtime = master.master!
    const read = async (): Promise<ReturnType<typeof asCloudBudget>> =>
      shape(
        asCloudBudget,
        (await get('/api/v2/cloud/budget', as('manager'))).json,
      )
    const before = await read()
    assert.equal(before.pending, undefined)
    assert.equal(typeof before.pools, 'number')
    assert.equal(typeof before.testStorage, 'number')
    assert.notEqual(before.deviceFarm, undefined)
    let on = true
    for (const [kind, dollars] of [
      ['pools', 10],
      ['testMachines', 5],
      ['testStorage', 1],
    ] as const)
      runtime.cloudSpend.register({
        kind,
        spends: (): boolean => on,
        rows: async () =>
          await Promise.resolve(
            on
              ? [
                  {
                    kind,
                    owner: kind,
                    account: 'do',
                    category: 'testMachines',
                    dollars,
                  },
                ]
              : [],
          ),
      })
    const held = runtime.cloudSpend.reserve('testMachines', 3)
    try {
      const during = await read()
      const near = (a: number | undefined, b: number): void =>
        assert(Math.abs((a ?? NaN) - b) < 1e-4, `${a} is not ${b}`)
      near(during.pools, before.pools! + 10)
      near(during.testMachines, before.testMachines! + 5)
      near(during.testStorage, before.testStorage! + 1)
      near(during.pending, 3)
      near(during.spent, before.spent! + 19)
      held.release()
      assert.equal((await read()).pending, undefined)
    } finally {
      held.release()
      on = false
    }
  })

  it('U16 GET /api/v2/cloud/budget: each account’s total by type and what makes it up, adding up to the total', async () => {
    const runtime = master.master!
    const db = runtime.database.db
    const read = async (): Promise<ReturnType<typeof asCloudBudget>> =>
      shape(
        asCloudBudget,
        (await get('/api/v2/cloud/budget', as('manager'))).json,
      )
    const key = runtime.keys.create(localOperator, {
      name: 'TeamStation CI',
      role: 'manager',
      permissions: ['testMachines.lease'],
    })
    const person = db
      .prepare('SELECT id,name,username FROM accounts ORDER BY id LIMIT 1')
      .get() as { id: number; name: string | null; username: string }
    const charge = (
      category: ChargedRow['category'],
      account: string,
      item: string,
      dollars: number,
      owner = 'x',
    ): ChargedRow => ({
      kind: category === 'testMachines' ? 'testMachines' : 'pools',
      owner,
      item,
      account,
      category,
      dollars,
    })
    let rows: ChargedRow[] = [
      ...Array.from({ length: 9 }, (_, index) =>
        charge('buildPools', 'do', `pool-${index + 1}`, index + 1),
      ),
      charge('browserPools', 'do', 'web', 0.5),
      charge('testMachines', 'do', 'tm-1', 4, `key:${key.id}`),
      charge('testMachines', 'do', 'tm-2', 3, `account:${person.id}`),
      charge('testMachines', 'do', 'tm-3', 2, 'key:0123456789abcdef'),
      charge('testStorage', 'do2', 'e2e-space', 1.25),
      charge('buildPools', 'mac', 'macs', 6),
      charge('deviceFarm', 'df', 'arn', 2.5),
    ]
    runtime.cloudSpend.register({
      kind: 'split',
      spends: () => false,
      rows: async () => await Promise.resolve(rows),
    })
    let broken = true
    runtime.cloudSpend.register({
      kind: 'broken',
      spends: () => false,
      rows: async () => {
        if (broken) throw new Error('no prices')
        return await Promise.resolve([])
      },
    })
    const held = runtime.cloudSpend.reserve('testMachines', 3)
    try {
      const budget = await read()
      const by = budget.byAccount!
      assert.deepEqual(
        Object.entries(by).map(([id, account]) => [id, account.total]),
        [
          ['do', 54.5],
          ['do2', 1.25],
          ['mac', 6],
          ['df', 2.5],
        ],
      )
      assert.equal(budget.pending, 3)
      assert.equal(
        Object.values(by).reduce((sum, account) => sum + account.total, 0),
        budget.spent! - budget.pending!,
      )
      for (const account of Object.values(by))
        assert.equal(
          Object.values(account.categories).reduce(
            (sum, category) => sum + (category?.dollars ?? 0),
            0,
          ),
          account.total,
        )
      const pools = by.do!.categories.buildPools!
      assert.equal(pools.items.length, 8)
      assert.deepEqual(pools.items[0], { name: 'pool-9', dollars: 9 })
      assert.deepEqual(pools.more, { count: 1, dollars: 1 })
      const vms = by.do!.categories.testMachines!
      assert.equal(vms.more, undefined)
      assert.deepEqual(
        vms.items.map((item) => item.dollars),
        [4, 3, 2],
      )
      assert.match(vms.items[0]!.name, /key "TeamStation CI" \(\w{6}\)$/)
      assert.equal(vms.items[1]!.name, person.name ?? person.username)
      assert.equal(vms.items[2]!.name, 'key 012345')
      assert.deepEqual(by.df!.categories.deviceFarm!.items, [
        { name: 'Phone sessions', dollars: 2.5 },
      ])

      // 15,000 test machines add no query over one.
      held.release()
      broken = false
      rows = []
      const insert = db.prepare(
        `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,created_at,expires_at,destroyed_at)
         VALUES(?,?,'p','[]','{}','ubuntu','24.04','x64','digitalocean','do','nyc3','s',1,1,1,1,'{}','inbound','k','k','destroyed',?,?,?)`,
      )
      const now = runtime.database.now()
      const add = (count: number): void => {
        runtime.database.transaction(() => {
          for (let index = 0; index < count; index++)
            insert.run(
              `tm-u16-${count}-${index}`,
              `key:${key.id}`,
              now - 60_000,
              now,
              now,
            )
        })
      }
      const prepare = db.prepare.bind(db)
      // The spend and owner reads; the master's own ticks may add some to a
      // read, so the fewest of three.
      const queries = async (): Promise<number> => {
        const counts: number[] = []
        for (let turn = 0; turn < 3; turn++) {
          let count = 0
          db.prepare = (sql): ReturnType<typeof prepare> => {
            if (
              / FROM (test_|cloud_|device_farm)|^SELECT name,created_by/.test(
                sql,
              )
            )
              count++
            return prepare(sql)
          }
          try {
            await read()
          } finally {
            db.prepare = prepare
          }
          counts.push(count)
        }
        return Math.min(...counts)
      }
      add(1)
      const one = await queries()
      assert(one > 0)
      add(15_000)
      assert.equal(await queries(), one)
      assert.equal(
        (await read()).byAccount!.do!.categories.testMachines!.items.length,
        1,
      )
    } finally {
      held.release()
      broken = false
      rows = []
      db.prepare("DELETE FROM test_machines WHERE id LIKE 'tm-u16-%'").run()
    }
    // An older master's answer has no split.
    const { byAccount, ...older } = await read()
    assert.notEqual(byAccount, undefined)
    assert.equal(asCloudBudget(older).byAccount, undefined)
  })

  it('GET /api/v2/apple/signing: the Apple ID, its teams, failures and teams being set up', async () => {
    await matrix('/api/v2/apple/signing', ['manager', 'admin'])
    assert.deepEqual(
      shape(
        asAppleSigning,
        (await get('/api/v2/apple/signing', as('manager'))).json,
      ),
      {
        signedIn: false,
        needsCode: false,
        failures: {},
        settingUp: [],
        disconnected: [],
      },
    )
  })

  it('GET /api/v2/settings/nodeTypes: each stored type in this release’s shape, an invalid one left out', async () => {
    master
      .master!.database.db.prepare(
        "INSERT INTO settings(area,value,updated_at,updated_by) VALUES('nodeTypes',?,0,'test') ON CONFLICT(area) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify({ legacy: {}, broken: { diskThresholdGb: -1 } }))
    const types = (await get('/api/v2/settings/nodeTypes', as('manager'))).json
    assert.deepEqual(Object.keys(types), ['legacy'])
    assert.equal(types.legacy.diskThresholdGb, 40)
  })

  it('GET /api/v2/groups/:id and GET /api/v2/apps: a group, and every app for its picker', async () => {
    const group = master.master!.people.groups(localOperator)[0]!
    await matrix(`/api/v2/groups/${group.id}`, ['manager', 'admin'])
    const read = shape(
      asGroupDetail,
      (await get(`/api/v2/groups/${group.id}`, as('manager'))).json,
    )
    assert.deepEqual(
      [read.name, read.members, read.apps.map((app) => app.slug)],
      ['Alpha testers', [f.people.tester], [ALPHA]],
    )
    assert.equal((await get('/api/v2/groups/424242', as('admin'))).status, 404)
    await matrix('/api/v2/apps', ['developer', 'manager', 'admin'])
    const apps = shape(
      asAppItems,
      (await get('/api/v2/apps', as('admin'))).json,
    )
    assert.deepEqual(
      apps.map((app) => [app.name, app.enabled]),
      [
        ['Alpha', true],
        ['Beta', true],
      ],
    )
  })

  it('GET /api/v2/projects/:slug/secrets/backups: whether secrets can be kept', async () => {
    await matrix('/api/v2/projects/reads/secrets/backups', [
      'developer',
      'manager',
      'admin',
    ])
    assert.deepEqual(
      shape(
        asSecretsBackups,
        (await get('/api/v2/projects/reads/secrets/backups', as('developer')))
          .json,
      ),
      { backupsConfigured: false },
    )
    // The list itself is unchanged.
    assert.deepEqual(
      (await get('/api/v2/projects/reads/secrets', as('developer'))).json,
      [],
    )
  })

  it('Install apps over the link: apps, an app, a branch, and Install as JSON', async () => {
    const tester = as('tester')
    const apps = shape(
      asAppsData,
      (await get('/api/v2/catalog/apps', tester)).json,
    )
    assert.deepEqual(
      apps.apps.map((app) => app.slug),
      [ALPHA],
    )
    const id = apps.apps[0]!.id
    const app = shape(
      asAppData,
      (await get(`/api/v2/catalog/apps/${id}?platform=android`, tester)).json,
    )
    assert.deepEqual(
      app.branches.map((branch) => branch.name),
      ['master'],
    )
    const branch = shape(
      asBranchData,
      (
        await get(
          `/api/v2/catalog/apps/${id}/branches/${branchKey('master')}?platform=android`,
          tester,
        )
      ).json,
    )
    assert.deepEqual(
      branch.builds.map((build) => [build.id, build.buildNumber]),
      [[f.build, '7']],
    )
    // Without the request proof, nothing installs.
    const unproven = await f.request(
      master,
      'POST',
      `/api/v2/catalog/builds/${f.build}/install`,
      { cookie: (tester as { cookie: string }).cookie, csrf: 'not-it' },
      {},
    )
    assert.equal(unproven.status, 403)
    const install = shape(
      asInstallAnswer,
      (await post(`/api/v2/catalog/builds/${f.build}/install`, tester)).json,
    )
    assert.equal(install.kind, 'download')
    assert.match(install.url!, /^\/install\/[A-Za-z0-9_-]{43}\/artifact$/)
    assert.equal(typeof install.expiresAt, 'number')
    const file = await get(install.url!, {})
    assert.equal(file.status, 200)
    assert.match(file.text, /^alpha android package/)
    // An app or build the tester may not see is unknown to her.
    assert.equal((await get('/api/v2/catalog/apps/424242', tester)).status, 404)
    assert.equal((await get('/api/v2/catalog/apps/nope', tester)).status, 404)
    assert.equal(
      (await post('/api/v2/catalog/builds/424242/install', tester)).status,
      404,
    )
    assert.equal((await get('/api/v2/catalog/apps', {})).status, 401)
    assert.equal(
      (await get('/api/v2/catalog/apps', { key: f.keys.manager })).status,
      401,
    )
  })

  it('Devices over the link: the list, a registration profile to download once, actions and completion', async () => {
    const tester = as('tester') as { cookie: string; csrf: string }
    const list = shape(
      asDevicesData,
      (await get('/api/v2/devices', tester)).json,
    )
    assert.deepEqual([list.devices, list.registration], [[], true])
    const made = shape(
      asRegistrationAnswer,
      (await post('/api/v2/devices/registrations', tester)).json,
    )
    assert.match(made.url, /^\/devices\/profiles\/[A-Za-z0-9_-]{43}$/)
    const profile = await get(made.url, {})
    assert.equal(profile.status, 200)
    assert.equal(
      profile.headers.get('content-type'),
      'application/x-apple-aspen-config; charset=utf-8',
    )
    assert.match(profile.text, /PayloadType/)
    assert.equal((await get(made.url, {})).status, 404)
    // A device of the tester's, registered on the master.
    const db = master.master!.database.db
    const now = Date.now()
    const device = Number(
      db
        .prepare(
          "INSERT INTO devices(udid,product,model,os_version,status,created_at,updated_at) VALUES(?,'iPhone14,5','iPhone 13','26.0','registered',?,?)",
        )
        .run('C'.repeat(40), now, now).lastInsertRowid,
    )
    db.prepare(
      'INSERT INTO account_devices(account_id,device_id,name,created_at) VALUES(?,?,?,?)',
    ).run(f.people.tester, device, 'Tess’s iPhone', now)
    master.master!.database.change('device', device)
    master.master!.database.change('account', f.people.tester)
    await f.c.until(
      () =>
        f.host
          .host!.cache.db.prepare(
            'SELECT 1 FROM account_devices WHERE device_id=?',
          )
          .get(device) != null,
      10_000,
      'the device on the host',
    )
    const selected = await post(`/api/v2/devices/${device}/select`, tester)
    assert.equal(selected.status, 200, selected.text)
    assert.equal(selected.json.selected, device)
    assert.match(
      selected.headers.getSetCookie().join(';'),
      new RegExp(`${DEVICE_COOKIE}=${device}`),
    )
    const chosen = {
      cookie: `${tester.cookie}; ${DEVICE_COOKIE}=${device}`,
      csrf: tester.csrf,
    }
    assert.equal((await get('/api/v2/devices', chosen)).json.selected, device)
    // Prepare for this device needs one selected.
    assert.deepEqual(
      shape(
        asPrepareAnswer,
        (await post(`/api/v2/catalog/builds/${f.build}/prepare`, tester)).json,
      ),
      { prepared: false },
    )
    const prepared = await post(
      `/api/v2/catalog/builds/${f.build}/prepare`,
      chosen,
    )
    // An Android build is not prepared for an iPhone.
    assert.deepEqual(
      [prepared.status, prepared.json],
      [400, { error: 'Device or build unavailable' }],
    )
    // Install an iOS build: register first without a device; with one, the
    // installer at the master's origin, or prepare a build not made for it.
    const provisioned = await f.publish('ios', '20', ['C'.repeat(40)])
    const unprovisioned = await f.publish('ios', '21')
    assert.deepEqual(
      (await post(`/api/v2/catalog/builds/${provisioned}/install`, tester))
        .json,
      { kind: 'register' },
    )
    const itms = shape(
      asInstallAnswer,
      (await post(`/api/v2/catalog/builds/${provisioned}/install`, chosen))
        .json,
    )
    assert.equal(itms.kind, 'itms')
    assert.equal(
      itms.url!.startsWith(
        'itms-services://?action=download-manifest&url=' +
          encodeURIComponent(`${MASTER_ORIGIN}/install/`),
      ),
      true,
    )
    assert.deepEqual(
      (await post(`/api/v2/catalog/builds/${unprovisioned}/install`, chosen))
        .json,
      { kind: 'prepare', buildId: unprovisioned },
    )
    const renamed = await post(`/api/v2/devices/${device}/rename`, chosen, {
      name: 'Work phone',
    })
    assert.equal(renamed.status, 200, renamed.text)
    assert.equal(
      (await post(`/api/v2/devices/${device}/explode`, chosen)).status,
      404,
    )
    assert.equal(
      (await post('/api/v2/devices/424242/select', chosen)).status,
      404,
    )
    const removed = await post(`/api/v2/devices/${device}/remove`, chosen)
    assert.equal(removed.status, 200, removed.text)
    assert.equal(removed.json.selected, undefined)
    assert.match(
      removed.headers.getSetCookie().join(';'),
      new RegExp(`${DEVICE_COOKIE}=;`),
    )
    assert.deepEqual(
      shape(
        asCompleteData,
        (await get('/api/v2/devices/complete/nope', tester)).json,
      ),
      { state: 'unavailable' },
    )
  })

  it('Install apps and Devices answer 503 while the host is away', async () => {
    const tester = as('tester')
    await f.c.drop('host', 500, async () => {
      for (const route of ['/api/v2/catalog/apps', '/api/v2/devices']) {
        const reply = await get(route, tester)
        assert.equal(reply.status, 503, reply.text)
        assert.match(reply.json.error, /cannot reach the Mason host/)
      }
    })
  })
})
