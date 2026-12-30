// The monthly cloud budget end to end: a real master on a loopback port,
// driven over HTTP and its live socket with a key of each role. Its spend is
// rows written for the month so far, so nothing is bought.
import assert from 'node:assert/strict'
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
import { monthStart } from './machines/spend.js'
import { localOperator } from './roles.js'

describe('The monthly cloud budget', function () {
  this.timeout(120_000)
  let c: Cluster
  const keys = {} as Record<Role, string>
  let log: string[] = []

  before(async () => {
    const root = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'cloud-budget-'),
    )
    c = await cluster(path.join(root, 'cluster'), {
      masterOptions: { cloud: { tickMs: 100 } },
    })
    for (const role of ['tester', 'developer', 'manager', 'admin'] as const)
      keys[role] = c.master.master!.keys.create(localOperator, {
        name: role,
        role,
      }).token
  })
  after(async () => {
    await c?.close()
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
    say(`# $${dollars} more spent`)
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
})
