// The monthly cloud budget end to end: a real master on a loopback port,
// driven over HTTP and its live socket with a key of each role. Its spend is
// rows written for the month so far, so nothing is bought.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { WebSocket } from 'ws'
import {
  asNotifications,
  asStatusInfo,
  asTestMachineSpend,
  TEST_MACHINE_SPEND_BY,
  type StatusInfo,
  type TestMachineSpend,
  type TestMachineSpendBy,
} from '../shared/api/index.js'
import type { LiveFrame } from '../shared/live.js'
import type { Role } from '../shared/permissions.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { FakeClock } from '../test/fakeClock.js'
import { FakeCloud } from '../test/fakeCloud.js'
import { FakePushService, type FakeBrowser } from '../test/fakePushService.js'
import { FakeMachines } from '../test/relayRig.js'
import { newPassword, signInAs, type WebSession } from '../test/webSession.js'
import { monthEnd, monthStart } from './machines/spend.js'
import { localOperator } from './roles.js'

describe('The monthly cloud budget', function () {
  this.timeout(120_000)
  let c: Cluster
  let cloud: FakeCloud
  const keys = {} as Record<Role, string>
  let log: string[] = []
  const machinesMade = new FakeMachines()
  const pushService = new FakePushService()
  /** The pop-ups' queue waits on this clock, so a test need not. */
  const pushClock = new FakeClock()
  /** Every line the master printed. */
  const printed: string[] = []

  before(async () => {
    const root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'cloud-budget-'),
    )
    cloud = new FakeCloud(root)
    await pushService.start()
    // E8 moves the pop-ups' clock 2 hours on, and a warning ends with its
    // month: in a month's last 3 hours both clocks start 3 hours before its end.
    const started = Date.now()
    const early = Math.max(0, started + 3 * 3_600_000 - monthEnd(started))
    const now = (): number => Date.now() - early
    pushClock.time = now()
    c = await cluster(path.join(root, 'cluster'), {
      masterOptions: {
        now,
        cloud: { tickMs: 100, provider: () => cloud },
        testMachines: { fixture: machinesMade },
        push: {
          services: [pushService.origin],
          ca: pushService.certificate.cert,
          clock: pushClock,
        },
      },
      print: (line) => printed.push(line),
    })
    await c.master.master!.settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'do',
          name: 'do',
          provider: 'digitalocean',
          key: 'dop_v1_' + 'a'.repeat(64),
        },
      ],
    })
    for (const role of ['tester', 'developer', 'manager', 'admin'] as const)
      keys[role] = c.master.master!.keys.create(localOperator, {
        name: role,
        role,
      }).token
  })
  after(async () => {
    await c?.close()
    await pushService.close()
    for (const machine of machinesMade.machines.values()) await machine.close()
  })

  const say = (...lines: string[]): void => {
    log.push(...lines)
  }
  /** Writes what `say` collected to the proof directory, when there is one. */
  const saveLog = (file: string): void => {
    const dir = process.env.MASON_PROOF_DIR
    if (dir != null) writeFileSync(path.join(dir, file), log.join('\n') + '\n')
    log = []
  }
  const setBudget = async (monthlyBudget: number): Promise<void> => {
    const reply = await c.api(
      'PUT',
      '/api/v2/settings/cloud/budget',
      { monthlyBudget },
      keys.admin,
    )
    assert.equal(reply.status, 200, reply.text)
    say(
      `$ PUT /api/v2/settings/cloud/budget {"monthlyBudget":${monthlyBudget}}`,
      '  200',
    )
  }
  let machines = 0
  /** A test machine, long gone, that cost `dollars` this month. */
  const spend = (dollars: number): void => {
    const { database } = c.master.master!
    const now = database.now()
    const start = monthStart(now)
    const end = start + Math.ceil((now - start) / 2)
    database.db
      .prepare(
        `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,created_at,expires_at,destroyed_at)
         VALUES(?,'key:k1','budget','[]','{}','ubuntu','24.04','x64','digitalocean','do','nyc3','s-4vcpu-8gb',4,8,160,?,'{}','inbound','','','destroyed',?,?,?)`,
      )
      .run(
        `tm-budget-${machines++}`,
        dollars / ((end - start) / 3_600_000),
        start,
        end,
        end,
      )
    say(`# $${Number(dollars.toFixed(2))} more spent`)
  }
  /** The cloud budget's lines among what a role's key is notified of. */
  const lines = async (role: Role): Promise<string[]> => {
    const reply = await c.api(
      'GET',
      '/api/v2/notifications',
      undefined,
      keys[role],
    )
    assert.equal(reply.status, 200, reply.text)
    const found = asNotifications(reply.json)
      .map((item) => item.text)
      .filter((text) => /cloud (spend|budget)/i.test(text))
    say(
      `$ GET /api/v2/notifications  as ${role}`,
      ...(found.length === 0 ? ['  no budget notice'] : []),
      ...found.map((text) => `  ${text}`),
    )
    return found
  }
  /** The master's next pass, with the spend and budget as they are now. */
  const pass = async (): Promise<void> => {
    // One under way may have read the spend before the change.
    await c.master.master!.pools.tick()
    await c.master.master!.pools.tick()
  }

  it('E1 a threshold passed is in the notices of managers and administrators and reaches an open page once; a raised budget takes it back', async () => {
    const url = c.master.web!.url.replace(
      /^https:\/\/[^:]+:/,
      'wss://127.0.0.1:',
    )
    /** An open page's status subscription, as `role`. */
    const watch = async (
      role: Role,
    ): Promise<{ frames: StatusInfo[]; close: () => void }> => {
      const ws = new WebSocket(`${url}/live`, {
        headers: { authorization: `Bearer ${keys[role]}` },
        rejectUnauthorized: false,
      })
      const frames: StatusInfo[] = []
      ws.on('message', (data) => {
        const frame = JSON.parse(String(data)) as LiveFrame
        assert.equal(frame.event, 'status')
        frames.push(asStatusInfo((frame as { data: unknown }).data))
      })
      await new Promise((resolve, reject) => {
        ws.once('open', resolve)
        ws.once('error', reject)
      })
      ws.send(JSON.stringify({ subscribe: 'status', key: 'shell' }))
      await c.until(() => frames.length === 1, 10_000, 'the first status')
      return { frames, close: () => ws.close() }
    }
    // Until the first pass, a status says that the spend is not read yet.
    await pass()
    const admin = await watch('admin')
    const developer = await watch('developer')
    try {
      /** The next status frame an administrator's page gets. */
      const next = async (count: number): Promise<unknown> => {
        await c.until(
          () => admin.frames.length >= count,
          10_000,
          `status frame ${count}`,
        )
        const { cloudBudget } = admin.frames[count - 1]!
        say(
          '$ /live {"subscribe":"status"}  as admin, the next frame',
          `  cloudBudget: ${cloudBudget ?? 'none'}`,
        )
        return cloudBudget
      }
      assert.equal(admin.frames[0]!.cloudBudget, undefined)
      assert.equal(admin.frames[0]!.cloudBudgetPending, undefined)
      await setBudget(100)
      spend(85)
      await pass()
      const ends =
        /; at this rate it (is spent|lasts until the reset) on \d{4}-\d\d-\d\d \(UTC\)$/
      for (const role of ['admin', 'manager'] as const) {
        const [line, ...more] = await lines(role)
        assert.deepEqual(more, [])
        assert(
          line!.startsWith(
            'Cloud spend this month is $85.00 of the $100 budget, past 80%; ',
          ),
          line,
        )
        assert.match(line!, ends)
      }
      for (const role of ['developer', 'tester'] as const)
        assert.deepEqual(await lines(role), [])
      assert.equal(await next(2), 80)

      // More dollars at one threshold change the line and send no frame.
      spend(1)
      await pass()
      assert.match((await lines('admin'))[0]!, /is \$86\.00 .* past 80%/)

      spend(10)
      await pass()
      const at95 = await lines('admin')
      assert.equal(at95.length, 1)
      assert.match(at95[0]!, /is \$96\.00 of the \$100 budget, past 95%; /)
      assert.match(at95[0]!, ends)
      assert.equal(await next(3), 95)

      await setBudget(1000)
      await pass()
      assert.deepEqual(await lines('admin'), [])
      assert.equal(await next(4), undefined)
      assert.equal(admin.frames.length, 4)
      // A developer's page was told of none of it.
      assert.equal(developer.frames.length, 1)
      assert.equal(developer.frames[0]!.cloudBudget, undefined)
      say('# and a developer’s open page got no frame at all')
    } finally {
      admin.close()
      developer.close()
    }
    saveLog('warnings.log')
  })

  it('E2 a spent budget refuses a machine, a snapshot and a test Space with its reset and who can raise it; mason status prints what is spent and left; a raised budget opens it', async () => {
    const master = c.master.master!
    const { db } = master.database
    db.prepare("DELETE FROM test_machines WHERE id LIKE 'tm-budget-%'").run()
    const create = {
      platform: { os: 'ubuntu', version: '24.04' },
      ttlMinutes: 30,
      purpose: 'budget',
    }
    /** A create as an administrator, and its answer's sentence. */
    const send = async (
      route: string,
      body: unknown,
    ): Promise<{ status: number; error?: string; id?: string }> => {
      const { status, json } = await c.api('POST', route, body, keys.admin)
      say(
        `$ POST ${route.replace(/tm-\w+/, '<machine>')} ${JSON.stringify(body)}`,
        `  ${status}${json.error == null ? '' : ` ${JSON.stringify({ error: json.error })}`}`,
      )
      return { status, error: json.error, id: json.id }
    }
    /** `mason status` on the master's data directory, as a person runs it. */
    const status = async (): Promise<string[]> => {
      const cli = new URL('../cli.js', import.meta.url).pathname
      const child = spawn(
        process.execPath,
        [cli, 'status', '--data', c.master.dir],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      )
      let out = ''
      child.stdout.on('data', (chunk: Buffer) => (out += chunk))
      const [code] = (await once(child, 'close')) as [number]
      assert.equal(code, 0, out)
      const found = out.split('\n').filter((line) => /cloud budget/i.test(line))
      say(
        '$ mason status  (its lines about the budget)',
        ...(found.length === 0 ? ['  none'] : []),
        ...found.map((line) => `  ${line}`),
      )
      return found
    }

    await setBudget(1000)
    const made = await send('/api/v2/test-machines', create)
    assert.equal(made.status, 201, made.error)
    await c.until(
      () => master.testMachines.row(made.id!)?.state === 'ready',
      20_000,
      'the machine',
    )
    // One whose provider takes snapshots, so only the budget refuses one.
    db.prepare(
      'UPDATE test_machines SET provider=\'digitalocean\', account=\'do\', price_hourly=0, capabilities=\'{"publicIp":true,"addressPair":true,"snapshot":true}\' WHERE id=?',
    ).run(made.id!)
    await pass()
    assert.deepEqual(await status(), [])

    await setBudget(100)
    // A hair over, since a price times its hours may round to just under $100.
    spend(100.000001)
    await pass()
    const reset = new Date(monthEnd(master.database.now()))
      .toISOString()
      .slice(0, 10)
    const sentence = `The monthly cloud budget of $100 is spent. It resets on ${reset} at 00:00 UTC; an administrator can raise it in Settings, under Cloud budget`
    const snapshots = `/api/v2/test-machines/${made.id}/snapshots`
    for (const [route, body] of [
      ['/api/v2/test-machines', create],
      [snapshots, {}],
      ['/api/v2/test-storage', { region: 'sfo3', name: 'over-budget' }],
    ] as const) {
      const refused = await send(route, body)
      assert.equal(refused.status, 409, route)
      assert.equal(refused.error, sentence, route)
    }
    assert.deepEqual(await status(), [
      'Cloud budget: $100.00 of $100 spent this month, $0.00 left',
      `Notice: ${sentence}`,
    ])

    await setBudget(1000)
    assert.equal((await send('/api/v2/test-machines', create)).status, 201)
    await pass()
    assert.deepEqual(await status(), [
      'Cloud budget: $100.00 of $1000 spent this month, $900.00 left',
    ])
    saveLog('refusal-and-status.log')
  })

  /** E3's keys: name, labels, project, machines, and their part of the test machines' dollars. */
  const CALLERS = [
    ['nightly-sweep', ['sweep'], 'web', 6, 0.34],
    ['release-gate', ['sweep', 'gate'], null, 3, 0.21],
    ['ios-regressions', ['gate'], null, 2, 0.13],
    ['web-e2e', ['e2e'], 'web', 4, 0.1],
    ['android-soak', ['soak'], null, 2, 0.07],
    ['docs-previews', [], null, 1, 0.05],
    ['perf-bench', ['bench'], null, 1, 0.04],
    ['installer-checks', ['gate'], null, 2, 0.03],
    ['api-smoke', [], null, 1, 0.02],
    ['scratch', [], null, 1, 0.01],
  ] as const
  const SPENT = 850
  type Row = [name: string, machines: number, dollars: number]
  interface Month {
    /** The rows each choice should answer, largest first. */
    expected: Record<TestMachineSpendBy, Row[]>
    /** Each key's token, by its name. */
    tokens: Record<string, string>
    /** Each key's owner label, by its name. */
    owners: Record<string, string>
  }
  let month: Month | undefined
  /** The month so far, $850 across every kind of spend, all of it ended so that it stands still. */
  const spendMonth = async (): Promise<Month> => {
    if (month != null) return month
    const master = c.master.master!
    const { db } = master.database
    const now = master.database.now()
    const start = monthStart(now)
    const at = (share: number): number =>
      start + Math.floor((now - start) * share)
    const hours = (from: number, to: number): number => (to - from) / 3_600_000
    // What E1 and E2 spent ended before this month.
    db.prepare(
      "UPDATE test_machines SET state='destroyed', created_at=?, destroyed_at=?",
    ).run(start - 2, start - 1)
    const owners: Record<string, string> = {}
    const tokens: Record<string, string> = {}
    for (const [name] of CALLERS) {
      const made = await c.api(
        'POST',
        '/api/v2/keys',
        { name, role: 'manager', permissions: ['testMachines.lease'] },
        keys.admin,
      )
      assert.equal(made.status, 201, made.text)
      owners[name] = `key:${made.json.id}`
      tokens[name] = made.json.token
    }
    // A pool machine that ran a stage of project web for half its life.
    cloud.sizes.set('s-16vcpu-32gb', { priceHourly: 0.28571 })
    db.prepare(
      "INSERT INTO cloud_machines(pool,size,state,account,browsers,fingerprint,created_at,destroyed_at) VALUES('linux-cloud','s-16vcpu-32gb','destroyed','do',0,'e3-worker',?,?)",
    ).run(start, at(0.4))
    const project = db
      .prepare(
        "INSERT INTO projects(slug,name,repository,format,timeout_seconds,enabled,created_at) VALUES('web','Web','https://example.test/web.git','pipeline',60,0,?)",
      )
      .run(start).lastInsertRowid
    db.prepare(
      "INSERT INTO jobs(id,project_id,number,branch,trigger,status,created,started,finished,request) VALUES('e3-job',?,1,'master','request','succeeded',?,?,?,'{}')",
    ).run(project, start, start, at(0.2))
    db.prepare(
      "INSERT INTO job_stages(job_id,name,position,kind,status,attempt,worker,assigned,started,finished) VALUES('e3-job','linux',0,'stage','succeeded',1,'e3-worker',?,?,?)",
    ).run(start, start, at(0.2))
    const pool = hours(start, at(0.4)) * 0.28571
    const used = pool * ((at(0.2) - start) / (at(0.4) - start))
    db.prepare(
      "INSERT INTO test_storage(name,account,region,endpoint,owner,owner_label,state,created_at,expires_at,deleted_at,bytes) VALUES('ci-artifacts','do','sfo3','https://sfo3.digitaloceanspaces.com',?,'web-e2e','deleted',?,?,?,900000000000)",
    ).run(owners['web-e2e']!, start, now, at(0.9))
    const whole = hours(start, monthEnd(now))
    const stored = hours(start, at(0.9)) / whole
    const space = (stored * 900000000000 * 0.02) / 2 ** 30
    db.prepare(
      "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,released_at,metered_minutes,total_minutes,price_per_minute) VALUES('e3','do','arn:e3','Pixel 9','android',?,?,120,125,0.17)",
    ).run(start, now)
    const phones = 120 * 0.17
    db.prepare(
      "INSERT INTO test_snapshots(id,name,machine,creator,provider,account,provider_name,os,version,arch,size,region,size_gb,mode,state,created_at,completed_at,expires_at,deleted_at,deleted_via) VALUES('ts-e3','web-base','tm-e3-0-0',?,'digitalocean','do','e3','ubuntu','24.04','x64','s-4vcpu-8gb','nyc3',60,'stop','deleted',?,?,?,?,'request')",
    ).run(owners['nightly-sweep']!, start, start, now, at(0.9))
    const snapshot = stored * 60 * 0.06
    const left = SPENT - pool - space - phones - snapshot
    CALLERS.forEach(([name, labels, slug, machines, share], n) => {
      for (let k = 0; k < machines; k++) {
        const until = at(0.9 * share + 0.05 * (k + 1))
        db.prepare(
          `INSERT INTO test_machines(id,owner,project,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,created_at,expires_at,destroyed_at)
           VALUES(?,?,?,'e3',?,'{}','ubuntu','24.04','x64','digitalocean','do','nyc3','s-4vcpu-8gb',4,8,160,?,'{}','inbound','','','destroyed',?,?,?)`,
        ).run(
          `tm-e3-${n}-${k}`,
          owners[name]!,
          slug,
          JSON.stringify(labels),
          (left * share) / machines / hours(start, until),
          start,
          until,
          until,
        )
      }
    })
    const largest = (rows: Row[]): Row[] =>
      rows.sort(([, , a], [, , b]) => b - a)
    month = {
      owners,
      tokens,
      expected: {
        key: largest([
          ...CALLERS.map(
            ([name, , , machines, share]): Row => [
              owners[name]!,
              machines,
              left * share +
                (name === 'nightly-sweep' ? snapshot : 0) +
                (name === 'web-e2e' ? space : 0),
            ],
          ),
          ['pools', 1, pool],
          ['deviceFarm', 0, phones],
        ]),
        label: largest([
          ['sweep', 9, left * 0.55 + snapshot],
          ['gate', 7, left * 0.37],
          ['e2e', 4, left * 0.1],
          ['soak', 2, left * 0.07],
          ['bench', 1, left * 0.04],
          ['none', 3, left * 0.08 + space + phones],
          ['pools', 1, pool],
        ]),
        project: largest([
          ['web', 11, left * 0.44 + snapshot + used],
          ['none', 13, left * 0.56 + space + phones],
          ['pools', 1, pool - used],
        ]),
      },
    }
    return month
  }
  const near = (actual: number, expected: number, what: string): void =>
    assert(
      Math.abs(actual - expected) < 1e-3,
      `${what}: ${actual}, not ${expected}`,
    )
  const spendBy = async (
    by: TestMachineSpendBy,
    key: string,
  ): Promise<TestMachineSpend> => {
    const reply = await c.api(
      'GET',
      `/api/v2/test-machines/spend?by=${by}`,
      undefined,
      key,
    )
    assert.equal(reply.status, 200, reply.text)
    return asTestMachineSpend(reply.json)
  }

  it('E3 the month’s spend by key, label and project covers every kind, largest first, with one total; a key that manages nothing sees its own', async () => {
    const { expected, owners, tokens } = await spendMonth()
    for (const by of TEST_MACHINE_SPEND_BY) {
      const answer = await spendBy(by, keys.admin)
      assert.deepEqual(
        answer.rows.map((row) => [row[by], row.machines]),
        expected[by].map(([name, machines]) => [name, machines]),
        by,
      )
      for (const [index, row] of answer.rows.entries())
        near(row.dollars, expected[by][index]![2], `${by} ${row[by]}`)
      near(answer.total, SPENT, `the total by ${by}`)
      assert.equal(answer.unread, undefined)
      assert.equal(answer.snapshots.count, 1)
    }
    const names = (await spendBy('key', keys.admin)).rows.map((row) => row.name)
    assert.equal(names.filter((name) => name != null).length, 8)
    assert.match(names[0]!, /key "nightly-sweep" \(\w{6}\)$/)
    // It holds testMachines.lease alone: its own machines and Space.
    const own = await spendBy('key', tokens['web-e2e']!)
    assert.deepEqual(
      own.rows.map((row) => [row.key, row.machines]),
      [[owners['web-e2e'], 4]],
    )
    const mine = expected.key.find(([name]) => name === owners['web-e2e'])!
    near(own.total, mine[2], 'its own total')
    assert.deepEqual(
      (await spendBy('project', tokens['web-e2e']!)).rows.map(
        (row) => row.project,
      ),
      ['web', 'none'],
    )
  })

  it('E3 the mason command prints the same rows and the one total by each', async function () {
    const bin = process.env.MASON_BIN
    if (bin == null) return this.skip()
    const { expected } = await spendMonth()
    log = [`# $${SPENT} spent this month, across every kind of cloud spend`]
    const keyFile = path.join(c.root, 'spend-key')
    writeFileSync(keyFile, keys.admin, { mode: 0o600 })
    const web = c.master.web!
    for (const by of TEST_MACHINE_SPEND_BY) {
      const child = spawn(
        bin,
        [
          ...['machine', 'spend', '--by', by],
          ...['--url', web.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')],
          ...['--pin', web.certificate!.pin, '--key-file', keyFile],
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
      let out = ''
      let errors = ''
      child.stdout.on('data', (chunk: Buffer) => (out += chunk))
      child.stderr.on('data', (chunk: Buffer) => (errors += chunk))
      const [code] = (await once(child, 'close')) as [number]
      assert.equal(code, 0, errors)
      assert.equal(errors, '')
      say(`$ mason machine spend --by ${by}`, out.trimEnd(), '  exit 0', '')
      const lines = out.trimEnd().split('\n')
      assert.match(
        lines[0]!,
        new RegExp(`^${by.toUpperCase()} +MACHINES +HOURS +DOLLARS$`),
      )
      const rows = lines.slice(1, -2).map((line) => line.split(/ +/))
      assert.deepEqual(
        rows.map(([name, machines]) => [name, Number(machines)]),
        expected[by].map(([name, machines]) => [name, machines]),
      )
      for (const [index, row] of rows.entries())
        near(
          Number(row[3]!.slice(1)),
          expected[by][index]![2],
          `${by} ${row[0]}`,
        )
      assert.match(
        lines.at(-2)!,
        by === 'label'
          ? /^Total \$850\.0000 for \d{4}-\d\d \(a charge with several labels is in each label's row\)$/
          : /^Total \$850\.0000 for \d{4}-\d\d$/,
      )
      assert.match(
        lines.at(-1)!,
        /^snapshots {2}1 \$\d+\.\d{4} \(included above, for whoever took them\)$/,
      )
    }
    saveLog('spend-by-caller.log')
  })

  it('E7 a manager’s browser subscribes and loses it with the sign-out or the role; no developer, key or other address gets in; no answer or log shows a private key or an endpoint', async () => {
    const master = c.master.master!
    // No warning stands, so subscribing alone sends nothing.
    await setBudget(1_000_000)
    await pass()
    log = []
    const password = await newPassword('Manager-Horse-9')
    const people = { mia: 'manager', dev: 'developer', root: 'admin' } as const
    const ids: Record<string, number> = {}
    for (const [username, role] of Object.entries(people))
      ids[username] = (
        await master.people.create(localOperator, {
          name: username,
          username,
          role,
          password,
        })
      ).id
    const browser = pushService.subscribe()
    /** Every answer's text, to look for what must not be there. */
    const answers: string[] = []
    /** One line per call; an endpoint is shown by its origin alone. */
    const call = async (
      as: string,
      method: string,
      route: string,
      send: () => Promise<{ status: number; text: string }>,
      body?: { endpoint: string },
    ): Promise<number> => {
      const { status, text } = await send()
      answers.push(text)
      say(
        `$ ${method} ${route}${body == null ? '' : ` {"endpoint":"${body.endpoint === browser.endpoint ? '<the browser’s>' : body.endpoint}",…}`}  as ${as}`,
        `  ${status} ${text}`,
      )
      return status
    }
    const web = async (
      session: WebSession,
      method: string,
      route: string,
      body?: { endpoint: string },
    ): Promise<number> =>
      await call(
        `${session.username}, signed in`,
        method,
        route,
        async () => await session.request(method, route, body),
        body,
      )
    /** How many browsers the master has. */
    const browsers = (): number => {
      const count = Number(
        master.database.db
          .prepare('SELECT COUNT(*) n FROM push_subscriptions')
          .get()!.n,
      )
      say(`# the master has ${count} browser${count === 1 ? '' : 's'}`)
      return count
    }
    const KEY = '/api/v2/push'
    const SUBSCRIPTION = '/api/v2/push/subscription'

    let mia = await signInAs(c.master, 'mia', 'Manager-Horse-9')
    assert.equal(await web(mia, 'GET', KEY), 200)
    assert.equal(
      Buffer.from(JSON.parse(answers[0]!).publicKey, 'base64url').length,
      65,
    )
    assert.equal(await web(mia, 'PUT', SUBSCRIPTION, browser), 200)
    assert.equal(browsers(), 1)

    const dev = await signInAs(c.master, 'dev', 'Manager-Horse-9')
    for (const [method, route, body] of [
      ['GET', KEY, undefined],
      ['PUT', SUBSCRIPTION, browser],
      ['DELETE', SUBSCRIPTION, browser],
    ] as const) {
      assert.equal(await web(dev, method, route, body), 403)
      assert.equal(
        await call(
          'an administrator’s API key',
          method,
          route,
          async () => await c.api(method, route, body, keys.admin),
          body,
        ),
        403,
      )
    }
    assert.equal(browsers(), 1)

    // A master as it is run, without the test's option.
    const plain = await cluster(path.join(c.root, 'plain'))
    try {
      const paul = await signInAs(plain.master, 'paul', 'Correct-Horse-9')
      for (const address of [
        'https://127.0.0.1/',
        'https://169.254.169.254/',
        'https://localhost/',
        `${pushService.origin}/`,
      ])
        assert.equal(
          await web(paul, 'PUT', SUBSCRIPTION, {
            ...browser,
            endpoint: address,
          }),
          400,
          address,
        )
      assert.equal(
        plain.master
          .master!.database.db.prepare(
            'SELECT COUNT(*) n FROM push_subscriptions',
          )
          .get()!.n,
        0,
      )
    } finally {
      await plain.close()
    }

    assert.equal(await web(mia, 'DELETE', '/api/v2/session'), 200)
    assert.equal(browsers(), 0)
    assert.equal(await web(mia, 'PUT', SUBSCRIPTION, browser), 401)

    say('# mia signs in again, in the same browser')
    mia = await signInAs(c.master, 'mia', 'Manager-Horse-9')
    assert.equal(await web(mia, 'PUT', SUBSCRIPTION, browser), 200)
    assert.equal(browsers(), 1)
    const root = await signInAs(c.master, 'root', 'Manager-Horse-9')
    const changed = await root.request('PUT', `/api/v2/people/${ids.mia}`, {
      role: 'developer',
    })
    assert.equal(changed.status, 200, changed.text)
    say('# an administrator makes mia a developer')
    assert.equal(browsers(), 0)

    assert.equal(await web(root, 'GET', '/api/v2/settings/webPush'), 200)
    const key = master.push.key()
    assert.deepEqual(JSON.parse(answers.at(-1)!), {
      publicKey: key.publicKey,
      privateKey: { set: true },
    })
    assert.equal(
      (
        await root.request('PUT', '/api/v2/settings/webPush', {
          privateKey: key.privateKey,
        })
      ).status,
      400,
    )
    const audit = JSON.stringify(
      master.database.db.prepare('SELECT * FROM audit').all(),
    )
    assert.match(audit, /push\.on/)
    assert(printed.length > 0)
    const secret = [
      key.privateKey,
      browser.endpoint,
      browser.keys.auth,
      browser.keys.p256dh,
    ]
    for (const [where, text] of [
      ['an answer', answers.join('\n')],
      ['the log', printed.join('\n')],
      ['the audit', audit],
    ] as const)
      for (const part of secret) assert(!text.includes(part), where)
    // The master called nobody.
    assert.deepEqual(pushService.requests, [])
    say(
      '# no answer, log line or audit entry holds the private key, the endpoint or its keys',
    )
    saveLog('push-access.log')
  })

  it('E8 each threshold reaches every subscribed browser once, through restarts, a push service that is down, one that never answers and a browser that is gone', async () => {
    const { db } = c.master.master!.database
    // Nothing spent this month but what this test spends.
    for (const table of [
      'cloud_machines',
      'device_farm_sessions',
      'test_snapshots',
      'test_storage',
    ])
      db.exec(`DELETE FROM ${table}`)
    db.exec("DELETE FROM test_machines WHERE state='destroyed'")
    await setBudget(100)
    await pass()
    const password = await newPassword('Manager-Horse-9')
    const names = new Map<FakeBrowser, string>()
    const subscribe = async (
      username: string,
      name = username,
    ): Promise<FakeBrowser> => {
      const session = await signInAs(c.master, username, 'Manager-Horse-9')
      const browser = pushService.subscribe()
      const { status, text } = await session.request(
        'PUT',
        '/api/v2/push/subscription',
        browser,
      )
      assert.equal(status, 200, text)
      names.set(browser, name)
      say(`$ PUT /api/v2/push/subscription  as ${name}`, `  ${status}`)
      return browser
    }
    for (const username of ['ana', 'ben'])
      await c.master.master!.people.create(localOperator, {
        name: username,
        username,
        role: 'manager',
        password,
      })
    const ana = await subscribe('ana')
    const ben = await subscribe('ben')

    /** Three more passes, and whatever they would have sent. */
    const quiet = async (): Promise<void> => {
      for (let i = 0; i < 3; i++) await pass()
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    let seen = 0
    /** Waits until the push service has had `count` more requests, and no further one comes. */
    const pushed = async (count: number): Promise<void> => {
      await c.until(
        () => pushService.requests.length >= seen + count,
        10_000,
        `${count} more pushes`,
      )
      await quiet()
      assert.equal(pushService.requests.length, seen + count)
      assert.equal(pushService.pushes.length, seen + count)
      const made = pushService.pushes.slice(seen)
      seen += count
      say(
        ...(made.length === 0
          ? ['  the push service got nothing']
          : made.map(
              ({ browser, message }) =>
                `  push to ${names.get(browser)}: ${message.title}: ${message.body}`,
            )),
      )
    }
    const answers = (what: string, answer: FakePushService['answer']): void => {
      say(`# the push service ${what}`)
      pushService.answer = answer
    }
    const restart = async (): Promise<void> => {
      say('$ mason serve  stopped and started')
      await c.restartMaster()
    }

    spend(85)
    await pass()
    await pushed(2)
    const [at80] = await lines('manager')
    assert.match(at80!, /past 80%/)
    for (const browser of [ana, ben])
      assert.deepEqual(pushService.texts(browser), [at80])
    say('# three more passes')
    await pushed(0)
    await restart()
    await pushed(0)

    answers('answers 503', () => 503)
    spend(11)
    const from = Date.now()
    await pass()
    const took = Date.now() - from
    assert(took < 5_000, `the passes took ${took} ms`)
    await pushed(2)
    const [at95] = await lines('manager')
    assert.match(at95!, /past 95%/)
    const made = await c.api(
      'POST',
      '/api/v2/test-machines',
      {
        platform: { os: 'ubuntu', version: '24.04' },
        ttlMinutes: 30,
        purpose: 'budget',
      },
      keys.admin,
    )
    assert.equal(made.status, 201, made.text)
    say('$ POST /api/v2/test-machines', `  ${made.status}`)
    answers('answers 201 again, a minute later', () => 201)
    pushClock.advance(60_000)
    await pushed(2)
    for (const browser of [ana, ben])
      assert.deepEqual(pushService.texts(browser), [at80, at95, at95])
    say('# an hour later')
    pushClock.advance(3_600_000)
    await pushed(0)

    answers('takes a request and never answers', () => 'hold')
    const phone = await subscribe('ben', 'ben’s second browser')
    await pushed(1)
    await restart()
    pushClock.advance(3_600_000)
    await pushed(0)
    assert.deepEqual(pushService.texts(phone), [at95])

    answers('answers 410 for ana, 201 for the others', (browser) =>
      browser === ana ? 410 : 201,
    )
    spend(5)
    await pass()
    await pushed(3)
    const [spent] = await lines('manager')
    assert.match(spent!, /^The monthly cloud budget of \$100 is spent\. /)
    for (const browser of [ana, ben, phone])
      assert.equal(pushService.texts(browser).at(-1), spent)
    const left = (): string[] =>
      c.master
        .master!.database.db.prepare('SELECT endpoint FROM push_subscriptions')
        .all()
        .map((row) => String(row.endpoint))
        .sort()
    assert.deepEqual(left(), [ben.endpoint, phone.endpoint].sort())
    say('# the master has 2 browsers: ana’s is gone')

    // Its page sends the dead address again, then one the browser made anew,
    // which gets the warning that stands.
    const page = await signInAs(c.master, 'ana', 'Manager-Horse-9')
    const again = await page.request('PUT', '/api/v2/push/subscription', ana)
    assert.equal(again.status, 410, again.text)
    assert(!again.text.includes(new URL(ana.endpoint).pathname))
    say(
      '$ PUT /api/v2/push/subscription  as ana, the same address',
      `  ${again.status} ${again.text}`,
    )
    assert.deepEqual(left(), [ben.endpoint, phone.endpoint].sort())
    await pushed(0)
    const renewed = await subscribe('ana', 'ana’s new address')
    await pushed(1)
    assert.deepEqual(pushService.texts(renewed), [spent])
    assert.equal(left().length, 3)

    await setBudget(1000)
    await pass()
    await pushed(0)
    assert.deepEqual(pushService.problems, [])
    for (const browser of names.keys())
      assert(!printed.join('\n').includes(new URL(browser.endpoint).pathname))
    saveLog('push-once.log')
  })
})
