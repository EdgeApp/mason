import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'mocha'
import { cluster, type Cluster } from '../test/cluster.js'
import { FakeCloud } from '../test/fakeCloud.js'
import { insertClaim, insertMachine } from '../test/addressRig.js'
import { ProviderError } from './cloud/digitalocean.js'
import { localOperator } from './roles.js'
import {
  asAddressCandidates,
  asAddressClaim,
  asAddressPair,
  asAddressPairs,
  asAddressReleased,
  asAddressRemoved,
  asAddressSpend,
  asCloudBudget,
  asTestMachine,
  asTestMachines,
} from '../shared/api/index.js'

// Answers are compared whole and read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

/** One exchange of address.api.json. */
interface Exchange {
  method: string
  path: string
  body?: Json
  status: number
  answer: Json
}

/** The Go CLI's fixture: the address routes' answers, in order. */
const recorded = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        '../../engine/pkg/mason/cmds/testdata/address.api.json',
        import.meta.url,
      ),
    ),
    'utf8',
  ),
) as Record<string, Exchange>

/** machine.api.json: the claim and release exchanges, and the machine answers with a pair. */
const machines = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        '../../engine/pkg/mason/cmds/testdata/machine.api.json',
        import.meta.url,
      ),
    ),
    'utf8',
  ),
) as Record<string, Exchange>

const TOKEN = 'dop_v1_' + 'a'.repeat(64)

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

describe('The address routes', function () {
  this.timeout(120_000)
  let c: Cluster
  let cloud: FakeCloud
  const keys: Record<string, string> = {}
  before(async () => {
    const dir = root('addresses-')
    // address.api.json's account.
    cloud = new FakeCloud(dir)
    cloud.addReservedIp('203.0.113.10', 'nyc3')
    cloud.addReservedIp('203.0.113.11', 'sfo3')
    cloud.assignOutside('203.0.113.11', '501')
    cloud.domains_.add('example.com')
    cloud.addRecord('example.com', 'pair-1', '203.0.113.10')
    cloud.addRecord('example.com', 'pair-2', '203.0.113.11')
    cloud.addRecord('example.com', 'www', '198.51.100.5')
    cloud.addRecord('example.com', 'twice', '203.0.113.10')
    cloud.addRecord('example.com', 'twice', '198.51.100.6')
    c = await cluster(path.join(dir, 'cluster'), {
      masterOptions: {
        cloud: { provider: () => cloud },
        // Only the cases' own passes reconcile: the tick would settle their seeded rows.
        testMachines: { reaperMs: 3_600_000 },
      },
    })
    const master = c.master.master!
    const make = (name: string, body: Json): void => {
      keys[name] = master.keys.create(localOperator, { name, ...body }).token
    }
    make('lease', { role: 'manager', permissions: ['testMachines.lease'] })
    make('other', { role: 'manager', permissions: ['testMachines.lease'] })
    make('manager', { role: 'manager' })
    make('developer', { role: 'developer' })
    make('admin', { role: 'admin' })
    await master.settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'do-test',
          name: 'do-test',
          provider: 'digitalocean',
          key: TOKEN,
        },
      ],
    })
  })
  after(async () => {
    await c?.close()
    await cloud?.close()
  })
  const call = async (
    method: string,
    route: string,
    body?: Json,
    key = keys.admin,
  ): Promise<{ status: number; json: Json; text: string }> =>
    await c.api(method, route, body, key)
  /** Empties the pool, releasing any claim a case left. */
  const empty = async (): Promise<void> => {
    const master = c.master.master!
    master.database.db
      .prepare(
        "UPDATE address_assignments SET state='released', release_via='reconcile', released_at=1 WHERE state<>'released'",
      )
      .run()
    for (const pair of master.addressPairs.pool())
      master.addressPairs.remove(localOperator, pair.name)
  }

  it('answers what address.api.json records, in order', async () => {
    const master = c.master.master!
    for (const name of [
      'candidates',
      'candidatesAccount',
      'import',
      'importAgain',
      'list',
      'listAvailable',
      'remove',
      'removeUnknown',
      'listEmpty',
      'importBoth',
      'labels',
      'listLabel',
      'labelsCleared',
      'listHeld',
      'spendMonth',
      'spendBadMonth',
    ]) {
      if (name === 'listHeld') {
        insertClaim(
          master.database.db,
          'pair-1.example.com',
          '203.0.113.10',
          'do-test',
          'tm-abcdefghij',
          'assigned',
        )
        master.addressPairs.markOutside(
          'pair-2.example.com',
          '501',
          localOperator,
        )
      }
      if (name === 'spendMonth') {
        const db = master.database.db
        const day = (date: number): number => Date.UTC(2026, 9, date)
        const stored = JSON.parse(
          (
            db
              .prepare("SELECT value FROM settings WHERE area='addressPairs'")
              .get() as { value: string }
          ).value,
        ) as { pairs: Array<{ name: string; addedAt: number }> }
        for (const pair of stored.pairs)
          pair.addedAt = pair.name === 'pair-1.example.com' ? day(1) : day(15)
        db.prepare("UPDATE settings SET value=? WHERE area='addressPairs'").run(
          JSON.stringify(stored),
        )
        const span = db.prepare(
          "INSERT INTO address_assignments(name,ip,account,machine,droplet,state,claimed_by,via,created_at,assigned_at,released_at,release_via) VALUES(?,?,'do-test',?,?,'released','key:k1',?,?,?,?,?)",
        )
        span.run(
          'pair-1.example.com',
          '203.0.113.10',
          'tm-abcdefghij',
          '601',
          'request',
          day(2),
          day(2),
          day(12),
          'request',
        )
        span.run(
          'pair-2.example.com',
          '203.0.113.11',
          null,
          '501',
          'reconcile',
          day(20),
          null,
          day(21),
          'reconcile',
        )
      }
      const exchange = recorded[name]!
      const reply = await call(exchange.method, exchange.path, exchange.body)
      assert.equal(reply.status, exchange.status, `${name}: ${reply.text}`)
      assert.deepEqual(reply.json, exchange.answer, name)
      if (reply.status < 300)
        (name.startsWith('candidates')
          ? asAddressCandidates
          : name === 'remove'
            ? asAddressRemoved
            : name.startsWith('labels')
              ? asAddressPair
              : name.startsWith('spend')
                ? asAddressSpend
                : asAddressPairs)(reply.json)
    }
    await empty()
  })

  it('checks each route’s permission first: listing for testMachines.lease, the rest for testMachines.manage', async () => {
    await call('POST', '/api/v2/addresses', {
      names: ['pair-1.example.com'],
    })
    const calls = cloud.ipCalls.length
    for (const [method, route, body] of [
      ['GET', '/api/v2/addresses/candidates', undefined],
      ['POST', '/api/v2/addresses', { names: ['pair-2.example.com'] }],
      ['DELETE', '/api/v2/addresses/pair-1.example.com', undefined],
    ] as Array<[string, string, Json]>)
      for (const key of [keys.lease, keys.manager, keys.developer]) {
        const reply = await call(method, route, body, key)
        assert.equal(reply.status, 403, `${method} ${route}: ${reply.text}`)
      }
    const developer = await call(
      'GET',
      '/api/v2/addresses',
      undefined,
      keys.developer,
    )
    assert.equal(developer.status, 403)
    assert.equal(developer.json.error, 'Not allowed for the developer role')
    assert.equal(
      (await call('GET', '/api/v2/addresses/spend', undefined, keys.developer))
        .status,
      403,
    )
    assert.equal(
      (await call('GET', '/api/v2/addresses', undefined, 'nope')).status,
      401,
    )
    // The holding machine is shown to every testMachines.lease key.
    insertClaim(
      c.master.master!.database.db,
      'pair-1.example.com',
      '203.0.113.10',
      'do-test',
      'tm-bcdefghijk',
      'assigned',
    )
    for (const key of [keys.lease, keys.other, keys.manager, keys.admin]) {
      const reply = await call('GET', '/api/v2/addresses', undefined, key)
      assert.equal(reply.status, 200)
      assert.equal(reply.json.pairs[0].machine, 'tm-bcdefghijk')
    }
    assert.equal(cloud.ipCalls.length, calls)
    await empty()
    assert.deepEqual(
      (await call('GET', '/api/v2/addresses?available=1')).json,
      { pairs: [] },
    )
  })

  it('U4.1 sets and clears a pair’s labels with testMachines.manage, checked before the body, audited; 400 per bad label, 404 unknown', async () => {
    const master = c.master.master!
    const since = (
      master.database.db.prepare('SELECT max(id) AS id FROM audit').get() as {
        id: number
      }
    ).id
    await call('POST', '/api/v2/addresses', {
      names: ['pair-1.example.com', 'pair-2.example.com'],
    })
    const route = '/api/v2/addresses/pair-1.example.com/labels'
    // A body that is not JSON is never read without the permission.
    for (const key of [keys.lease, keys.manager, keys.developer]) {
      const reply = await c.api('PUT', route, '{not json', key)
      assert.equal(reply.status, 403, reply.text)
    }
    assert.equal(
      (await call('PUT', route, { labels: ['a'] }, 'nope')).status,
      401,
    )
    const set = await call('PUT', route, {
      labels: ['slice-a', 'slice-a', 'ci:e2e'],
    })
    assert.equal(set.status, 200, set.text)
    assert.deepEqual(set.json.labels, ['slice-a', 'ci:e2e'])
    asAddressPair(set.json)
    for (const [body, status, sentence] of [
      [{ labels: ['Bad'] }, 400, /^The label Bad is 1 to 60 lower-case/],
      [{ labels: 'a' }, 400, /^A labels request is \{labels\}, a list$/],
      [
        { labels: Array.from({ length: 11 }, (_, i) => `l${i}`) },
        400,
        /^An address pair has at most 10 labels$/,
      ],
    ] as Array<[Json, number, RegExp]>) {
      const reply = await call('PUT', route, body)
      assert.equal(reply.status, status, reply.text)
      assert.match(reply.json.error, sentence)
    }
    const unknown = await call(
      'PUT',
      '/api/v2/addresses/nope.example.com/labels',
      { labels: ['a'] },
    )
    assert.equal(unknown.status, 404)
    assert.equal(unknown.json.error, 'No address pair nope.example.com')
    // A held pair takes labels too.
    insertClaim(
      master.database.db,
      'pair-2.example.com',
      '203.0.113.11',
      'do-test',
      'tm-cdefghijkl',
      'assigned',
    )
    const held = await call(
      'PUT',
      '/api/v2/addresses/pair-2.example.com/labels',
      {
        labels: ['slice-a'],
      },
    )
    assert.equal(held.status, 200, held.text)
    assert.equal(held.json.state, 'assigned')
    const labelled = await call(
      'GET',
      '/api/v2/addresses?label=slice-a',
      undefined,
      keys.lease,
    )
    assert.deepEqual(
      labelled.json.pairs.map((pair: Json) => pair.name),
      ['pair-1.example.com', 'pair-2.example.com'],
    )
    assert.deepEqual(
      (
        await call('GET', '/api/v2/addresses?label=slice-a&available=1')
      ).json.pairs.map((pair: Json) => pair.name),
      ['pair-1.example.com'],
    )
    for (const [query, sentence] of [
      ['label=Bad', 'label is an address pair label'],
      ['label=a&label=b', 'label is given once'],
    ]) {
      const reply = await call('GET', `/api/v2/addresses?${query}`)
      assert.equal(reply.status, 400, query)
      assert.equal(reply.json.error, sentence, query)
    }
    const cleared = await call('PUT', route, { labels: [] })
    assert.equal(cleared.status, 200)
    assert.equal('labels' in cleared.json, false)
    const rows = master.database.db
      .prepare(
        "SELECT target,via FROM audit WHERE action='addressPair.labels' AND id>? ORDER BY id",
      )
      .all(since) as Array<{ target: string; via: string }>
    assert.deepEqual(
      rows.map((row) => row.target),
      ['pair-1.example.com', 'pair-2.example.com', 'pair-1.example.com'],
    )
    await empty()
  })

  it('reads its queries and bodies', async () => {
    for (const [route, sentence] of [
      ['/api/v2/addresses?available=yes', 'available is 1 or absent'],
      [
        '/api/v2/addresses/candidates?account=a&account=b',
        'account is given once',
      ],
      [
        '/api/v2/addresses/candidates?account=nope',
        'No DigitalOcean account named nope',
      ],
    ]) {
      const reply = await call('GET', route!)
      assert.equal(reply.status, sentence!.startsWith('No') ? 404 : 400, route)
      assert.equal(reply.json.error, sentence, route)
    }
    assert.equal(
      (await call('GET', '/api/v2/addresses?available=0')).status,
      200,
    )
    const empty = await call('POST', '/api/v2/addresses', {})
    assert.equal(empty.status, 400)
    assert.equal(empty.json.error, 'names is a list of DNS names')
    const missing = await call('POST', '/api/v2/addresses', {
      names: ['www.example.com'],
    })
    assert.equal(missing.status, 422)
    assert.equal(
      missing.json.error,
      "www.example.com is not an A record of a reserved IP or of a Proxmox host's public address in do-test",
    )
    // A provider that refuses is 502 with its sentence.
    const reservedIps = cloud.reservedIps.bind(cloud)
    cloud.reservedIps = async (): Promise<never> => {
      throw new ProviderError(
        'DigitalOcean GET /reserved_ips: 503 down',
        'unavailable',
      )
    }
    try {
      const down = await call('GET', '/api/v2/addresses/candidates')
      assert.equal(down.status, 502)
      assert.equal(down.json.error, 'DigitalOcean GET /reserved_ips: 503 down')
    } finally {
      cloud.reservedIps = reservedIps
    }
  })

  it('is mounted before masterApi’s catch-all, and leaves the test-machine routes as they are', async () => {
    const listed = await call('GET', '/api/v2/addresses', undefined, keys.lease)
    assert.equal(listed.status, 200)
    assert.deepEqual(listed.json, { pairs: [] })
    const claim = await call(
      'POST',
      '/api/v2/test-machines/tm-nonexistent/address',
      {},
      keys.lease,
    )
    assert.equal(claim.status, 404)
    assert.deepEqual(claim.json, {
      error: 'No test machine tm-nonexistent',
    })
    assert.equal(
      (
        await call(
          'POST',
          '/api/v2/test-machines/tm-nonexistent/address',
          {},
          'nope',
        )
      ).status,
      401,
    )
    const nope = await call('GET', '/api/v2/nope')
    assert.equal(nope.status, 404)
    assert.deepEqual(nope.json, { error: 'Not found' })
    const machines = await call(
      'GET',
      '/api/v2/test-machines',
      undefined,
      'nope',
    )
    assert.equal(machines.status, 401)
    assert.equal(typeof machines.json.error, 'string')
    assert.equal(
      (await call('GET', '/api/v2/test-machines', undefined, keys.lease))
        .status,
      200,
    )
    const unknown = await call(
      'GET',
      '/api/v2/test-machines/tm-nonexistent',
      undefined,
      keys.lease,
    )
    assert.equal(unknown.status, 404)
    assert.deepEqual(Object.keys(unknown.json), ['error'])
  })

  it('answers the claim and release exchanges machine.api.json records', async () => {
    const master = c.master.master!
    await call('POST', '/api/v2/addresses', { names: ['pair-1.example.com'] })
    // The recorded machine: ready in do-test's nyc3, on droplet 601.
    insertMachine(master.database.db, 'tm-abcdefghij', 'do-test', '601')
    for (const name of [
      'claim',
      'claimAgain',
      'showPaired',
      'listPaired',
      'release',
      'releaseNone',
    ]) {
      const exchange = machines[name]!
      const reply = await call(
        exchange.method,
        // The recorded machine is another key's: the admin lists every one.
        name === 'listPaired' ? `${exchange.path}?all=1` : exchange.path,
        exchange.method === 'POST' ? {} : undefined,
        keys.admin,
      )
      assert.equal(reply.status, exchange.status, `${name}: ${reply.text}`)
      if (name === 'claim') {
        asAddressClaim(reply.json)
        assert.equal(typeof reply.json.assignedAt, 'number')
        assert.deepEqual(
          { ...reply.json, assignedAt: exchange.answer.assignedAt },
          exchange.answer,
        )
      } else if (name === 'showPaired') {
        // The recorded machine is written by hand; its pair is the live one's.
        asTestMachine(exchange.answer)
        assert.deepEqual(reply.json.addressPair, exchange.answer.addressPair)
      } else if (name === 'listPaired') {
        asTestMachines(exchange.answer)
        assert.deepEqual(
          reply.json.find((entry: Json) => entry.id === 'tm-abcdefghij')
            .addressPair,
          exchange.answer[0].addressPair,
        )
      } else {
        assert.deepEqual(reply.json, exchange.answer, name)
        if (name === 'release') asAddressReleased(reply.json)
      }
    }
    assert.deepEqual(cloud.ipCalls.slice(-4), [
      'read 203.0.113.10',
      'assign 203.0.113.10 601',
      'read 203.0.113.10',
      'unassign 203.0.113.10',
    ])
    const machine = await call(
      'GET',
      '/api/v2/test-machines/tm-abcdefghij',
      undefined,
      keys.admin,
    )
    assert.equal('addressPair' in machine.json, false)
    await empty()
    master.database.db
      .prepare("UPDATE test_machines SET state='destroyed' WHERE id=?")
      .run('tm-abcdefghij')
  })

  it('claims and releases only on a machine the caller may reach, with testMachines.lease, before the body or the id', async () => {
    const master = c.master.master!
    await call('POST', '/api/v2/addresses', { names: ['pair-1.example.com'] })
    const owner = master.keys.list().find((key) => key.name === 'lease')!
    insertMachine(
      master.database.db,
      'tm-owned',
      'do-test',
      '602',
      'ready',
      `key:${owner.id}`,
    )
    const route = '/api/v2/test-machines/tm-owned/address'
    for (const [method, body] of [
      ['POST', { name: 7 }],
      ['DELETE', undefined],
    ] as Array<[string, Json]>) {
      const reply = await call(method, route, body, keys.developer)
      assert.equal(reply.status, 403, `${method}: ${reply.text}`)
      // Another lease holder gets the same 404 as for an unknown machine.
      for (const id of ['tm-owned', 'tm-unknown']) {
        const hidden = await call(
          method,
          `/api/v2/test-machines/${id}/address`,
          body,
          keys.other,
        )
        assert.equal(hidden.status, 404, `${method} ${id}: ${hidden.text}`)
        assert.equal(hidden.json.error, `No test machine ${id}`)
      }
    }
    const bad = await call('POST', route, { name: 7 }, keys.lease)
    assert.equal(bad.status, 400)
    assert.equal(bad.json.error, 'A claim is {name?}, name an address pair')
    const extra = await call('POST', route, { other: 1 }, keys.lease)
    assert.equal(extra.status, 400)
    const claimed = await call(
      'POST',
      route,
      { name: 'pair-1.example.com' },
      keys.lease,
    )
    assert.equal(claimed.status, 200, claimed.text)
    assert.equal(claimed.json.machine, 'tm-owned')
    // The pair's holder is shown to every lease holder; the machine only to its owner.
    const listed = await call('GET', '/api/v2/addresses', undefined, keys.other)
    assert.equal(listed.json.pairs[0].machine, 'tm-owned')
    // testMachines.manage may release any machine's pair.
    const released = await call('DELETE', route, undefined, keys.admin)
    assert.equal(released.status, 200, released.text)
    assert.deepEqual(released.json, { released: 'pair-1.example.com' })
    const audit = master.database.db
      .prepare(
        "SELECT action, target FROM audit WHERE action LIKE 'addressPair.%' ORDER BY id DESC LIMIT 2",
      )
      .all()
      .map((row) => `${row.action} ${row.target}`)
    assert.deepEqual(audit, [
      'addressPair.release pair-1.example.com tm-owned',
      'addressPair.claim pair-1.example.com tm-owned',
    ])
    // A provider refusal is 502 with its sentence, and the claim is closed.
    const assign = cloud.assignReservedIp.bind(cloud)
    cloud.assignReservedIp = async (): Promise<never> => {
      throw new ProviderError('DigitalOcean POST: 422 nope', 'other')
    }
    try {
      const down = await call('POST', route, {}, keys.lease)
      assert.equal(down.status, 502)
      assert.equal(down.json.error, 'DigitalOcean POST: 422 nope')
    } finally {
      cloud.assignReservedIp = assign
    }
    assert.equal(master.addressPairs.claimOf('tm-owned'), undefined)
    master.database.db
      .prepare("UPDATE test_machines SET state='destroyed' WHERE id=?")
      .run('tm-owned')
    await empty()
  })

  it('reports the pool’s spend to testMachines.lease, beside the budget and outside it', async () => {
    const master = c.master.master!
    await call('POST', '/api/v2/addresses', {
      names: ['pair-1.example.com'],
    })
    // In the pool since this month began, on no droplet.
    const db = master.database.db
    const stored = JSON.parse(
      (
        db
          .prepare("SELECT value FROM settings WHERE area='addressPairs'")
          .get() as { value: string }
      ).value,
    ) as { pairs: Array<{ addedAt: number }> }
    const now = Date.now()
    const start = Date.UTC(
      new Date(now).getUTCFullYear(),
      new Date(now).getUTCMonth(),
    )
    stored.pairs[0]!.addedAt = start
    db.prepare("UPDATE settings SET value=? WHERE area='addressPairs'").run(
      JSON.stringify(stored),
    )
    const spend = await call(
      'GET',
      '/api/v2/addresses/spend',
      undefined,
      keys.lease,
    )
    assert.equal(spend.status, 200, spend.text)
    const answer = asAddressSpend(spend.json)
    assert.equal(answer.month, new Date(now).toISOString().slice(0, 7))
    assert.equal(answer.pairs[0]?.name, 'pair-1.example.com')
    assert.ok(answer.total > 0)
    const budget = asCloudBudget(
      (await call('GET', '/api/v2/cloud/budget')).json,
    )
    assert.ok((budget.addressPairs ?? 0) > 0, JSON.stringify(budget))
    assert.ok(Math.abs((budget.addressPairs ?? 0) - answer.total) < 0.001)
    // Not in CloudSpend: the budget's total, and so its refusals, leave the pool out.
    assert.equal(budget.spent, budget.testMachines)
    assert.ok(
      Math.abs((await master.cloudSpend.total()) - budget.spent!) < 0.001,
    )
    const rows = await master.cloudSpend.rows(start, Date.now())
    assert.equal(rows.filter((row) => row.kind === 'addressPairs').length, 0)
    const bad = await call(
      'GET',
      '/api/v2/addresses/spend?month=x',
      undefined,
      keys.lease,
    )
    assert.equal(bad.status, 400)
    assert.equal(bad.json.error, 'month is YYYY-MM')
    await empty()
  })

  it('reconciles at start before the address routes answer', async () => {
    await call('POST', '/api/v2/addresses', {
      names: ['pair-1.example.com'],
    })
    insertMachine(
      c.master.master!.database.db,
      'tm-start00001',
      'do-test',
      '701',
    )
    insertClaim(
      c.master.master!.database.db,
      'pair-1.example.com',
      '203.0.113.10',
      'do-test',
      'tm-start00001',
      'assigned',
    )
    c.master
      .master!.database.db.prepare(
        "UPDATE address_assignments SET droplet='701' WHERE machine='tm-start00001'",
      )
      .run()
    // Live past the restart: the reaper's first tick would end a machine past its TTL.
    c.master
      .master!.database.db.prepare(
        "UPDATE test_machines SET expires_at=? WHERE id='tm-start00001'",
      )
      .run(Date.now() + 3_600_000)
    // While the master is down, someone unassigns the IP (the fake never had it on 701).
    const hold = cloud.holdIp('reservedIps')
    await c.restartMaster()
    let answered = false
    const listing = call('GET', '/api/v2/addresses').then((reply) => {
      answered = true
      return reply
    })
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(answered, false)
    hold()
    const reply = await listing
    assert.equal(reply.status, 200)
    assert.deepEqual(
      reply.json.pairs.map((pair: Json) => pair.state),
      ['free'],
    )
    const row = c.master
      .master!.database.db.prepare(
        "SELECT release_via FROM address_assignments WHERE machine='tm-start00001'",
      )
      .get() as { release_via: string }
    assert.equal(row.release_via, 'outside')
    c.master
      .master!.database.db.prepare(
        "UPDATE test_machines SET state='destroyed' WHERE id='tm-start00001'",
      )
      .run()
    await empty()
  })

  it('refuses settings writes to addressPairs, and an account with pairs cannot be removed until they are', async () => {
    const master = c.master.master!
    assert.equal(
      master.settings.names().filter((name) => name === 'addressPairs').length,
      1,
    )
    const write = await call('PUT', '/api/v2/settings/addressPairs', {
      pairs: [],
    })
    assert.equal(write.status, 403)
    assert.equal(
      write.json.error,
      'Address pairs are changed with mason address',
    )
    await call('POST', '/api/v2/addresses', {
      names: ['pair-1.example.com', 'pair-2.example.com'],
    })
    const read = await call('GET', '/api/v2/settings/addressPairs')
    assert.equal(read.status, 200)
    assert.deepEqual(
      read.json.pairs.map((pair: Json) => pair.name),
      ['pair-1.example.com', 'pair-2.example.com'],
    )
    await assert.rejects(
      master.cloudAccounts.remove(localOperator, 'do-test'),
      /Account do-test is used by address pair pair-1.example.com, address pair pair-2.example.com; change or remove them first/,
    )
    await empty()
    await master.cloudAccounts.remove(localOperator, 'do-test')
    assert.equal(master.cloudAccounts.get('do-test'), undefined)
    const none = await call('GET', '/api/v2/addresses/candidates')
    assert.equal(none.status, 404)
    assert.equal(none.json.error, 'No DigitalOcean account')
  })
})
