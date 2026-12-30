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
  type StatusInfo,
} from '../shared/api/index.js'
import type { LiveFrame } from '../shared/live.js'
import type { Role } from '../shared/permissions.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { FakeCloud } from '../test/fakeCloud.js'
import { FakeMachines } from '../test/relayRig.js'
import { monthEnd, monthStart } from './machines/spend.js'
import { localOperator } from './roles.js'

describe('The monthly cloud budget', function () {
  this.timeout(120_000)
  let c: Cluster
  const keys = {} as Record<Role, string>
  let log: string[] = []
  const machinesMade = new FakeMachines()

  before(async () => {
    const root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'cloud-budget-'),
    )
    const cloud = new FakeCloud(root)
    c = await cluster(path.join(root, 'cluster'), {
      masterOptions: {
        cloud: { tickMs: 100, provider: () => cloud },
        testMachines: { fixture: machinesMade },
      },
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
})
