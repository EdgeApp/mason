import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'mocha'
import { cluster, type Cluster } from '../test/cluster.js'
import { FakeCloud } from '../test/fakeCloud.js'
import { FakeMachines } from '../test/relayRig.js'
import { localOperator } from './roles.js'
import {
  asTestMachine,
  asTestSnapshot,
  asTestSnapshots,
} from '../shared/api/index.js'

// Answers are compared whole and read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

/** One exchange of snapshot.api.json. */
interface Exchange {
  method: string
  path: string
  status: number
  answer: Json
}

/** The Go CLI's fixture: the snapshot routes' answers, written by hand. */
const recorded = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        '../../engine/pkg/mason/cmds/testdata/snapshot.api.json',
        import.meta.url,
      ),
    ),
    'utf8',
  ),
) as Record<string, Exchange>

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

/** The keys an answer always has: optional ones are left out. */
const required = (value: Json): string[] =>
  Object.keys(value)
    .filter(
      (key) =>
        ![
          'sizeGb',
          'minDiskGb',
          'priorState',
          'reason',
          'deletedVia',
          'completedAt',
          'deletedAt',
          'transfers',
        ].includes(key),
    )
    .sort()

describe('The snapshot routes', function () {
  this.timeout(120_000)
  const provider = new FakeMachines()
  let cloud: FakeCloud
  let c: Cluster
  const keys: Record<string, string> = {}
  before(async () => {
    cloud = new FakeCloud(root('snapshot-cloud-'))
    c = await cluster(root('snapshot-routes-'), {
      masterOptions: {
        testMachines: { fixture: provider },
        cloud: { provider: () => cloud },
      },
    })
    const master = c.master.master!
    await master.settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'do-test',
          name: 'do-test',
          provider: 'digitalocean',
          key: 'dop_v1_' + 'a'.repeat(64),
        },
      ],
    })
    const make = (name: string, body: Json): void => {
      keys[name] = master.keys.create(localOperator, { name, ...body }).token
    }
    make('lease', { role: 'manager', permissions: ['testMachines.lease'] })
    make('other', { role: 'manager', permissions: ['testMachines.lease'] })
    make('developer', { role: 'developer' })
    make('admin', { role: 'admin' })
  })
  after(async () => {
    await c?.close()
    for (const machine of provider.machines.values()) await machine.close()
  })

  const api = async (
    method: string,
    route: string,
    body?: unknown,
    key = keys.lease,
  ): Promise<{ status: number; json: Json; text: string }> =>
    await c.api(method, route, body, key)

  /** A ready machine, its record moved to do-test with the snapshot capability. */
  const machine = async (
    key = keys.lease,
    options: { fixture?: boolean } = {},
  ): Promise<string> => {
    const made = await api(
      'POST',
      '/api/v2/test-machines',
      {
        platform: { os: 'ubuntu', version: '>=24.04' },
        ttlMinutes: 30,
        purpose: 'snapshot routes',
      },
      key,
    )
    assert.equal(made.status, 201, made.text)
    const id = made.json.id as string
    const db = c.master.master!.database.db
    const end = Date.now() + 20_000
    while (c.master.master!.testMachines.row(id)?.state !== 'ready') {
      if (Date.now() > end) throw new Error(`${id} never ready`)
      await delay(20)
    }
    if (options.fixture === true)
      db.prepare(
        'UPDATE test_machines SET capabilities=\'{"publicIp":false,"addressPair":false,"snapshot":true}\' WHERE id=?',
      ).run(id)
    else {
      db.prepare(
        'UPDATE test_machines SET provider=\'digitalocean\', account=\'do-test\', capabilities=\'{"publicIp":true,"addressPair":true,"snapshot":true}\' WHERE id=?',
      ).run(id)
      cloud.addDroplet(id)
    }
    return id
  }

  const until = async (id: string, state: string): Promise<Json> => {
    const end = Date.now() + 20_000
    for (;;) {
      const read = await api('GET', `/api/v2/snapshots/${id}`)
      if (read.json.state === state) return read.json
      if (Date.now() > end)
        throw new Error(`${id} never ${state}: ${read.text}`)
      await delay(20)
    }
  }

  it('refuses a key without testMachines.lease with 403 before it reads a body or an id', async () => {
    for (const [method, route, body] of [
      ['POST', '/api/v2/test-machines/tm-aaaaaaaaaa/snapshots', { mode: 'x' }],
      ['POST', '/api/v2/test-machines/tm-aaaaaaaaaa/restore', { snapshot: 7 }],
      ['GET', '/api/v2/snapshots', undefined],
      ['GET', '/api/v2/snapshots/ts-aaaaaaaaaa', undefined],
      ['DELETE', '/api/v2/snapshots/ts-aaaaaaaaaa', undefined],
      ['POST', '/api/v2/snapshots/ts-aaaaaaaaaa/regions', { region: 7 }],
    ] as const) {
      const reply = await api(method, route, body, keys.developer)
      assert.equal(reply.status, 403, `${method} ${route}: ${reply.text}`)
    }
    const unknown = await api(
      'GET',
      '/api/v2/snapshots',
      undefined,
      'not-a-key',
    )
    assert.equal(unknown.status, 401)
  })

  it('takes, lists, shows and deletes snapshots shared across keys, in the shapes snapshot.api.json records', async () => {
    const id = await machine()
    const taken = await api('POST', `/api/v2/test-machines/${id}/snapshots`, {
      name: 'route-live',
      ttlHours: 48,
    })
    assert.equal(taken.status, 202, taken.text)
    asTestSnapshot(taken.json)
    assert.equal(taken.json.state, 'creating')
    assert.deepEqual(required(taken.json), required(recorded.take!.answer))
    const available = await until(taken.json.id, 'available')
    assert.deepEqual(
      Object.keys(available).sort(),
      Object.keys(recorded.available!.answer).sort(),
    )
    // Another lease key reads and deletes it; the machine stays its owner's.
    const other = await api(
      'POST',
      `/api/v2/test-machines/${id}/snapshots`,
      {},
      keys.other,
    )
    assert.equal(other.status, 404)
    assert.equal(other.json.error, `No test machine ${id}`)
    const madeUp = await api(
      'POST',
      '/api/v2/test-machines/tm-aaaaaaaaaa/snapshots',
      {},
      keys.other,
    )
    assert.equal(madeUp.status, 404)
    assert.equal(madeUp.json.error, 'No test machine tm-aaaaaaaaaa')
    const list = await api('GET', '/api/v2/snapshots', undefined, keys.other)
    assert.equal(list.status, 200)
    asTestSnapshots(list.json)
    assert(list.json.some((entry: Json) => entry.id === taken.json.id))
    assert.deepEqual(
      (await api('GET', '/api/v2/snapshots?all=1', undefined, keys.other)).json,
      list.json,
    )
    assert.deepEqual(
      (await api('GET', `/api/v2/snapshots?machine=${id}`)).json.map(
        (entry: Json) => entry.id,
      ),
      [taken.json.id],
    )
    const byName = await api(
      'GET',
      '/api/v2/snapshots/route-live',
      undefined,
      keys.other,
    )
    assert.equal(byName.json.id, taken.json.id)
    assert.equal(byName.json.creator.startsWith('key:'), true)
    const deleting = await api(
      'DELETE',
      '/api/v2/snapshots/route-live',
      undefined,
      keys.other,
    )
    assert.equal(deleting.status, 202, deleting.text)
    assert.deepEqual(
      Object.keys(deleting.json).sort(),
      Object.keys(recorded.delete!.answer).sort(),
    )
    const deleted = await until(taken.json.id, 'deleted')
    assert.deepEqual(
      Object.keys(deleted).sort(),
      Object.keys(recorded.deleted!.answer).sort(),
    )
    assert.equal(
      (await api('GET', '/api/v2/snapshots')).json.some(
        (entry: Json) => entry.id === taken.json.id,
      ),
      false,
    )
    assert.equal(
      (await api('GET', '/api/v2/snapshots?deleted=1')).json.some(
        (entry: Json) => entry.id === taken.json.id,
      ),
      true,
    )
    const missing = await api('GET', '/api/v2/snapshots/route-live')
    assert.equal(missing.status, 404)
    assert.equal(missing.json.error, 'No snapshot route-live')
    // The audit names each caller.
    const audit = c.master
      .master!.database.db.prepare(
        "SELECT action, target FROM audit WHERE action LIKE 'testSnapshot.%' AND target=? ORDER BY id",
      )
      .all(taken.json.id)
      .map((row) => ({ ...row }))
    assert.deepEqual(audit, [
      { action: 'testSnapshot.create', target: taken.json.id },
      { action: 'testSnapshot.delete', target: taken.json.id },
    ])
  })

  it('answers each refusal with its status and sentence', async () => {
    const id = await machine()
    for (const [body, sentence] of [
      [{ name: 'TS-bad' }, 'Snapshot name TS-bad is invalid'],
      [{ ttlHours: 721 }, 'ttlHours is a whole number of hours from 1 to 720'],
      [{ mode: 'pause' }, 'mode is live or stop'],
      [{ owner: 'me' }, 'A snapshot request has no field owner'],
    ] as const) {
      const reply = await api(
        'POST',
        `/api/v2/test-machines/${id}/snapshots`,
        body,
      )
      assert.equal(reply.status, 400, JSON.stringify(body))
      assert.equal(reply.json.error, sentence)
    }
    const big = await api('POST', `/api/v2/test-machines/${id}/snapshots`, {
      name: 'x'.repeat(70_000),
    })
    assert.equal(big.status, 413)
    const first = await api('POST', `/api/v2/test-machines/${id}/snapshots`, {
      name: 'route-taken',
    })
    assert.equal(first.status, 202)
    await until(first.json.id, 'available')
    const second = await machine()
    const taken = await api(
      'POST',
      `/api/v2/test-machines/${second}/snapshots`,
      {
        name: 'route-taken',
      },
    )
    assert.equal(taken.status, recorded.taken!.status)
    assert.equal(
      taken.json.error,
      `Snapshot name route-taken is taken by ${first.json.id}`,
    )
    assert.deepEqual(
      Object.keys(taken.json),
      Object.keys(recorded.taken!.answer),
    )
    cloud.holdActions.add('snapshot')
    const held = await api(
      'POST',
      `/api/v2/test-machines/${second}/snapshots`,
      {},
    )
    const busy = await api(
      'POST',
      `/api/v2/test-machines/${second}/snapshots`,
      {},
    )
    assert.equal(busy.status, recorded.busy!.status)
    assert.equal(
      busy.json.error,
      `Test machine ${second} is busy: snapshot ${held.json.id} is being taken`,
    )
    const creating = await api('DELETE', `/api/v2/snapshots/${held.json.id}`)
    assert.equal(creating.status, 409)
    assert.equal(creating.json.error, `Snapshot ${held.json.id} is creating`)
    cloud.holdActions.clear()
    for (const action of cloud.actions.values())
      if (action.status === 'in-progress') cloud.release(action.actionId)
    await until(held.json.id, 'available')
    const fixture = await machine(keys.lease, { fixture: true })
    const none = await api(
      'POST',
      `/api/v2/test-machines/${fixture}/snapshots`,
      {},
    )
    assert.equal(none.status, recorded.noSnapshots!.status)
    assert.equal(
      none.json.error,
      `Test machine ${fixture}'s provider takes no snapshots`,
    )
    assert.equal(recorded.missing!.status, 404)
    const failedName = await api('GET', '/api/v2/snapshots/no-such-name')
    assert.equal(failedName.status, 404)
    assert.deepEqual(
      Object.keys(failedName.json),
      Object.keys(recorded.missing!.answer),
    )
  })

  it('U3.13 refuses a snapshot while the monthly budget is spent (409) or cannot be read (503)', async () => {
    const id = await machine()
    const master = c.master.master!
    await master.settings.set(localOperator, 'cloud', {
      monthlyBudget: 0,
      pools: [],
    })
    try {
      const spent = await api(
        'POST',
        `/api/v2/test-machines/${id}/snapshots`,
        {},
      )
      assert.equal(spent.status, 409, spent.text)
      assert.equal(
        spent.json.error,
        'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
      )
    } finally {
      await master.settings.set(localOperator, 'cloud', {
        monthlyBudget: 200,
        pools: [],
      })
    }
    let down = true
    master.cloudSpend.register({
      kind: 'broken',
      spends: (): boolean => down,
      rows: async () => {
        await Promise.resolve()
        if (down) throw new Error('the meter is down')
        return []
      },
    })
    try {
      const unread = await api(
        'POST',
        `/api/v2/test-machines/${id}/snapshots`,
        {},
      )
      assert.equal(unread.status, 503, unread.text)
      assert.equal(
        unread.json.error,
        'The monthly cloud budget cannot be checked: The cloud spend of broken (the meter is down) could not be read',
      )
    } finally {
      down = false
    }
  })

  it('restores a machine in place: 202 with the machine restoring, then done; each refusal with its status', async () => {
    const id = await machine()
    const second = await machine()
    const taken = await api('POST', `/api/v2/test-machines/${id}/snapshots`, {
      name: 'route-restore',
    })
    await until(taken.json.id, 'available')
    const master = c.master.master!
    // A spent budget does not stop a restore.
    await master.settings.set(localOperator, 'cloud', {
      monthlyBudget: 0,
      pools: [],
    })
    try {
      const started = await api('POST', `/api/v2/test-machines/${id}/restore`, {
        snapshot: 'route-restore',
      })
      assert.equal(started.status, 202, started.text)
      asTestMachine(started.json)
      assert.equal(started.json.state, 'restoring')
      assert.equal(started.json.restore.state, 'running')
      assert.equal(started.json.restore.snapshot, taken.json.id)
    } finally {
      await master.settings.set(localOperator, 'cloud', {
        monthlyBudget: 200,
        pools: [],
      })
    }
    const end = Date.now() + 20_000
    let shown: Json
    for (;;) {
      shown = (await api('GET', `/api/v2/test-machines/${id}`)).json
      if (shown.state !== 'restoring' && shown.restore.state !== 'running')
        break
      if (Date.now() > end) throw new Error(`never restored: ${shown.state}`)
      await delay(20)
    }
    assert.equal(shown.state, 'ready')
    assert.equal(shown.restore.state, 'done')
    for (const [route, body, key, status, sentence] of [
      [
        `/api/v2/test-machines/${second}/restore`,
        { snapshot: taken.json.id },
        keys.lease,
        422,
        `Snapshot ${taken.json.id} is of test machine ${id}, not ${second}`,
      ],
      [
        `/api/v2/test-machines/${id}/restore`,
        { snapshot: 'ts-aaaaaaaaaa' },
        keys.lease,
        404,
        'No snapshot ts-aaaaaaaaaa',
      ],
      [
        `/api/v2/test-machines/${id}/restore`,
        { snapshot: taken.json.id },
        keys.other,
        404,
        `No test machine ${id}`,
      ],
      [
        `/api/v2/test-machines/${id}/restore`,
        {},
        keys.lease,
        400,
        'A restore request names its snapshot: an id or a name',
      ],
    ] as const) {
      const reply = await api('POST', route, body, key)
      assert.equal(reply.status, status, reply.text)
      assert.deepEqual(reply.json, { error: sentence })
    }
    const fixture = await machine(keys.lease, { fixture: true })
    const none = await api('POST', `/api/v2/test-machines/${fixture}/restore`, {
      snapshot: taken.json.id,
    })
    assert.equal(none.status, 409)
    const audit = master.database.db
      .prepare(
        "SELECT target FROM audit WHERE action='testMachine.restore' ORDER BY id",
      )
      .all()
      .map((row) => ({ ...row }))
    assert.deepEqual(audit, [{ target: id }])
  })

  it('U5.1 U5.9 transfer copies a snapshot to another region: 202 running, then done with the region, or failed; each refusal with its status, in the shapes snapshot.api.json records', async () => {
    const id = await machine()
    const taken = await api('POST', `/api/v2/test-machines/${id}/snapshots`, {
      name: 'route-transfer',
    })
    await until(taken.json.id, 'available')
    const sid = taken.json.id as string
    const keysOf = (value: Json): string[] => Object.keys(value).sort()
    cloud.holdActions.add('transfer')
    const started = await api(
      'POST',
      `/api/v2/snapshots/route-transfer/regions`,
      {
        region: 'sfo3',
      },
    )
    assert.equal(started.status, recorded.transfer!.status, started.text)
    asTestSnapshot(started.json)
    assert.deepEqual(keysOf(started.json), keysOf(recorded.transfer!.answer))
    assert.deepEqual(
      keysOf(started.json.transfers[0]),
      keysOf(recorded.transfer!.answer.transfers[0]),
    )
    assert.equal(started.json.transfers[0].state, 'running')
    const running = await api('GET', `/api/v2/snapshots/${sid}`)
    assert.deepEqual(
      keysOf(running.json),
      keysOf(recorded.transferring!.answer),
    )
    // Each refusal while it runs, and after.
    const copying = await api('POST', `/api/v2/snapshots/${sid}/regions`, {
      region: 'sfo3',
    })
    assert.equal(copying.status, 409)
    assert.deepEqual(copying.json, {
      error: `Snapshot ${sid} is being copied to sfo3`,
    })
    const held = await api('DELETE', `/api/v2/snapshots/${sid}`)
    assert.equal(held.status, 409)
    assert.deepEqual(held.json, {
      error: `Snapshot ${sid} is being copied to sfo3`,
    })
    cloud.holdActions.clear()
    for (const action of cloud.actions.values())
      if (action.status === 'in-progress') cloud.release(action.actionId)
    const end = Date.now() + 20_000
    let done: Json
    for (;;) {
      done = (await api('GET', `/api/v2/snapshots/${sid}`)).json
      if (done.transfers[0].state !== 'running') break
      if (Date.now() > end)
        throw new Error(`never copied: ${JSON.stringify(done)}`)
      await delay(20)
    }
    assert.equal(done.transfers[0].state, 'done')
    assert.deepEqual(done.regions, ['nyc3', 'sfo3'])
    assert.deepEqual(keysOf(done), keysOf(recorded.transferred!.answer))
    assert.deepEqual(
      keysOf(done.transfers[0]),
      keysOf(recorded.transferred!.answer.transfers[0]),
    )
    for (const [route, body, status, sentence] of [
      [
        `/api/v2/snapshots/${sid}/regions`,
        { region: 'sfo3' },
        409,
        `Snapshot ${sid} is already in sfo3`,
      ],
      [
        `/api/v2/snapshots/${sid}/regions`,
        { region: 'fra1' },
        422,
        'do-test has no region fra1',
      ],
      [
        '/api/v2/snapshots/ts-aaaaaaaaaa/regions',
        { region: 'sfo3' },
        404,
        'No snapshot ts-aaaaaaaaaa',
      ],
      [
        `/api/v2/snapshots/${sid}/regions`,
        { region: 'SFO3' },
        400,
        'region is a region slug, as sfo3',
      ],
      [
        `/api/v2/snapshots/${sid}/regions`,
        { region: 'sfo3', to: 1 },
        400,
        'A transfer request has no field to',
      ],
    ] as const) {
      const reply = await api('POST', route, body)
      assert.equal(reply.status, status, reply.text)
      assert.deepEqual(reply.json, { error: sentence })
    }
    // A copy whose action errors is failed with the provider's sentence.
    c.master
      .master!.database.db.prepare(
        'UPDATE test_snapshots SET regions=\'["nyc3"]\' WHERE id=?',
      )
      .run(sid)
    cloud.errorActions.add('transfer')
    try {
      const failing = await api('POST', `/api/v2/snapshots/${sid}/regions`, {
        region: 'sfo3',
      })
      assert.equal(failing.status, 202, failing.text)
      let failed: Json
      for (;;) {
        failed = (await api('GET', `/api/v2/snapshots/${sid}`)).json
        if (failed.transfers[0].state !== 'running') break
        if (Date.now() > end) throw new Error('never failed')
        await delay(20)
      }
      assert.equal(failed.transfers[0].state, 'failed')
      assert.match(
        failed.transfers[0].reason,
        /^DigitalOcean action \d+ failed$/,
      )
      assert.deepEqual(failed.regions, ['nyc3'])
      assert.deepEqual(keysOf(failed), keysOf(recorded.transferFailed!.answer))
      assert.deepEqual(
        keysOf(failed.transfers[0]),
        keysOf(recorded.transferFailed!.answer.transfers[0]),
      )
    } finally {
      cloud.errorActions.clear()
    }
    // A spent budget is 409 before anything else.
    const master = c.master.master!
    await master.settings.set(localOperator, 'cloud', {
      monthlyBudget: 0,
      pools: [],
    })
    try {
      const spent = await api(
        'POST',
        '/api/v2/snapshots/ts-aaaaaaaaaa/regions',
        {
          region: 'sfo3',
        },
      )
      assert.equal(spent.status, 409, spent.text)
      assert.equal(
        spent.json.error,
        'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
      )
    } finally {
      await master.settings.set(localOperator, 'cloud', {
        monthlyBudget: 200,
        pools: [],
      })
    }
    const audit = master.database.db
      .prepare(
        "SELECT target FROM audit WHERE action='testSnapshot.transfer' ORDER BY id",
      )
      .all()
      .map((row) => ({ ...row }))
    assert.deepEqual(audit, [{ target: sid }, { target: sid }])
  })

  it('records every exchange in a shape the routes answer', () => {
    for (const [name, exchange] of Object.entries(recorded)) {
      if (name === 'comment') continue
      if (exchange.status >= 400) {
        assert.deepEqual(Object.keys(exchange.answer), ['error'], name)
        continue
      }
      if (Array.isArray(exchange.answer)) asTestSnapshots(exchange.answer)
      else {
        asTestSnapshot(exchange.answer)
        assert.deepEqual(
          required(exchange.answer),
          required(recorded.take!.answer),
          name,
        )
      }
    }
    assert.equal(recorded.take!.status, 202)
    assert.equal(recorded.delete!.status, 202)
  })
})
