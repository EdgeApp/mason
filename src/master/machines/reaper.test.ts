import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, it } from 'mocha'
import type { CloudAccount } from '../cloud/accounts.js'
import type { CloudProvider, ProviderMachine } from '../cloud/digitalocean.js'
import { MasterDatabase } from '../database.js'
import { OnwardConnections } from '../relay/onward.js'
import { TestMachines } from './machines.js'
import { MachineProviders } from './providers.js'
import { Reaper, REAPER_MS, reaperTick } from './reaper.js'
import { CloudSpend } from './spend.js'

describe('The reaper', () => {
  it('runs each source in turn, past a failing listing and a failing item, and a later source too', async () => {
    const lines: string[] = []
    const reaped: string[] = []
    const reaper = new Reaper({
      now: (): number => 5,
      log: (line): void => {
        lines.push(line)
      },
    })
    reaper.register({
      kind: 'broken',
      due: () => {
        throw new Error('listing failed')
      },
      reap: async () => undefined,
    })
    reaper.register<string>({
      kind: 'items',
      due: (now) => [`a${now}`, 'bad', 'b'],
      reap: async (item) => {
        if (item === 'bad') throw new Error('stuck item')
        reaped.push(item)
        await Promise.resolve()
      },
    })
    reaper.register<string>({
      kind: 'extra',
      due: async () => await Promise.resolve(['x']),
      reap: async (item) => {
        reaped.push(item)
      },
    })
    await reaper.tick()
    assert.deepEqual(reaped, ['a5', 'b', 'x'])
    assert.deepEqual(lines, [
      'The reaper could not list broken: listing failed',
      'The reaper could not end a items item: stuck item',
    ])
  })

  it('ticks at start and on its timer, one pass at a time, and stops', async () => {
    let passes = 0
    let thrice = (): void => undefined
    const third = new Promise<void>((resolve) => (thrice = resolve))
    const reaper = new Reaper({ now: Date.now, tickMs: 20 })
    reaper.register({
      kind: 'count',
      due: () => {
        if (++passes === 3) thrice()
        return []
      },
      reap: async () => undefined,
    })
    reaper.start()
    assert.equal(passes, 1)
    // However late the timer is; one that never ticks times out.
    await third
    await reaper.stop()
    const seen = passes
    await delay(40)
    assert.equal(passes, seen)
  })

  it('reads MASON_TEST_REAPER_MS only with --test-endpoints, and refuses under 1000', () => {
    assert.equal(REAPER_MS, 30_000)
    assert.equal(reaperTick(false, {}), 30_000)
    assert.equal(reaperTick(false, { MASON_TEST_REAPER_MS: '5000' }), 30_000)
    assert.equal(reaperTick(true, { MASON_TEST_REAPER_MS: '5000' }), 5000)
    assert.equal(reaperTick(true, {}), 30_000)
    assert.throws(
      () => reaperTick(true, { MASON_TEST_REAPER_MS: '999' }),
      /1000 or more/,
    )
    assert.throws(
      () => reaperTick(true, { MASON_TEST_REAPER_MS: 'soon' }),
      /MASON_TEST_REAPER_MS is soon/,
    )
  })

  it('lists only the accounts test machines name, and destroys an orphan after two listings', async () => {
    const clock = { now: Date.UTC(2026, 11, 2) }
    const database = new MasterDatabase(
      new DatabaseSync(':memory:'),
      () => clock.now,
    )
    const listed: string[] = []
    const destroyed: string[] = []
    const droplets: Record<string, ProviderMachine[]> = {
      a: [
        { id: '11', name: 'tm-orphanaaaa', status: 'active', tags: [] },
        { id: '12', name: 'tm-liveaaaaaa', status: 'active', tags: [] },
      ],
      b: [{ id: '21', name: 'tm-orphanbbbb', status: 'active', tags: [] }],
    }
    const cloud = (account: string): CloudProvider =>
      ({
        list: async (tag: string) => {
          listed.push(`${account} ${tag}`)
          return await Promise.resolve(droplets[account]!)
        },
        destroy: async (id: string) => {
          destroyed.push(`${account} ${id}`)
          await Promise.resolve()
        },
      }) as unknown as CloudProvider
    const machines = new TestMachines({
      database,
      providers: new MachineProviders({
        accounts: (): CloudAccount[] =>
          [
            { id: 'a', name: 'a', provider: 'digitalocean', key: 'k' },
            { id: 'b', name: 'b', provider: 'digitalocean', key: 'k' },
          ] as unknown as CloudAccount[],
        testerPools: (): [] => [],
        providerOf: (account): CloudProvider => cloud(account),
      }),
      setting: (): undefined => undefined,
      budget: (): number => 200,
      spend: new CloudSpend({ now: (): number => clock.now }),
      onward: new OnwardConnections(),
      masterId: 'm0',
    })
    const reaper = new Reaper({ now: (): number => clock.now })
    for (const source of machines.reapSources()) reaper.register(source)
    await reaper.tick()
    assert.deepEqual(listed, [])
    const insert = (
      id: string,
      account: string | null,
      provider: string,
    ): void => {
      database.db
        .prepare(
          `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,provider_id,created_at,expires_at)
           VALUES(?,'key:k1','p','[]','{}','ubuntu','24.04','x64',?,?,'nyc3','s',1,1,1,0,'{}','inbound','k','k','ready','12',?,?)`,
        )
        .run(id, provider, account, clock.now, clock.now + 3_600_000)
    }
    insert('tm-fixtureaaa', null, 'fixture')
    await reaper.tick()
    assert.deepEqual(listed, [])
    insert('tm-liveaaaaaa', 'a', 'digitalocean')
    await reaper.tick()
    assert.deepEqual(listed, ['a mason-tm-m0'])
    assert.deepEqual(destroyed, [])
    clock.now += 5 * 60_000
    await reaper.tick()
    assert.deepEqual(listed, ['a mason-tm-m0', 'a mason-tm-m0'])
    assert.deepEqual(destroyed, ['a 11'])
    const audit = database.db
      .prepare(
        "SELECT target,via FROM audit WHERE action='testMachine.destroy'",
      )
      .all()
    assert.deepEqual(
      audit.map((row) => ({ ...row })),
      [{ target: 'tm-orphanaaaa', via: 'reaper orphan' }],
    )
    await machines.stop()
  })

  it('U1.4 lists only accounts a live row or one destroyed in the last day names, at most every 5 minutes', async () => {
    const clock = { now: Date.UTC(2026, 11, 2) }
    const database = new MasterDatabase(
      new DatabaseSync(':memory:'),
      () => clock.now,
    )
    const listed: string[] = []
    const cloud = (account: string): CloudProvider =>
      ({
        list: async (tag: string) => {
          listed.push(`${account} ${tag}`)
          return await Promise.resolve([])
        },
        destroy: async () => undefined,
      }) as unknown as CloudProvider
    const machines = new TestMachines({
      database,
      providers: new MachineProviders({
        accounts: (): CloudAccount[] =>
          ['A', 'B', 'C'].map((id) => ({
            id,
            name: id,
            provider: 'digitalocean',
            key: 'k',
          })) as unknown as CloudAccount[],
        testerPools: (): [] => [],
        providerOf: (account): CloudProvider => cloud(account),
      }),
      setting: (): undefined => undefined,
      budget: (): number => 200,
      spend: new CloudSpend({ now: (): number => clock.now }),
      onward: new OnwardConnections(),
      masterId: 'm0',
    })
    const insert = (
      id: string,
      account: string,
      state: string,
      destroyedAt: number | null,
    ): void => {
      database.db
        .prepare(
          `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,provider_id,created_at,expires_at,destroyed_at)
           VALUES(?,'key:k1','p','[]','{}','ubuntu','24.04','x64','digitalocean',?,'nyc3','s',1,1,1,0,'{}','inbound','k','k',?,'1',?,?,?)`,
        )
        .run(
          id,
          account,
          state,
          clock.now - 4 * 86_400_000,
          clock.now + 3_600_000,
          destroyedAt,
        )
    }
    insert('tm-liveaaaaaa', 'A', 'ready', null)
    insert('tm-recentbbbb', 'B', 'destroyed', clock.now - 23 * 3_600_000)
    insert('tm-oldccccccc', 'C', 'destroyed', clock.now - 3 * 86_400_000)
    const orphan = machines
      .reapSources()
      .find((source) => source.kind === 'testMachines orphan')!
    await orphan.due(clock.now)
    assert.deepEqual(listed, ['A mason-tm-m0', 'B mason-tm-m0'])
    clock.now += 5 * 60_000 - 1
    await orphan.due(clock.now)
    assert.deepEqual(listed, ['A mason-tm-m0', 'B mason-tm-m0'])
    clock.now += 1
    await orphan.due(clock.now)
    assert.deepEqual(listed, [
      'A mason-tm-m0',
      'B mason-tm-m0',
      'A mason-tm-m0',
      'B mason-tm-m0',
    ])
    await machines.stop()
  })

  it('lists every account a row ever named hourly, and reaps an orphan in an account whose last row was destroyed days ago', async () => {
    const clock = { now: Date.UTC(2026, 11, 2) }
    const database = new MasterDatabase(
      new DatabaseSync(':memory:'),
      () => clock.now,
    )
    const listed: string[] = []
    const destroyed: string[] = []
    const droplets: Record<string, ProviderMachine[]> = {
      A: [],
      C: [{ id: '31', name: 'tm-orphancccc', status: 'active', tags: [] }],
    }
    const cloud = (account: string): CloudProvider =>
      ({
        list: async () => {
          listed.push(account)
          return await Promise.resolve(droplets[account]!)
        },
        destroy: async (id: string) => {
          destroyed.push(`${account} ${id}`)
          await Promise.resolve()
        },
      }) as unknown as CloudProvider
    const machines = new TestMachines({
      database,
      providers: new MachineProviders({
        accounts: (): CloudAccount[] =>
          ['A', 'C'].map((id) => ({
            id,
            name: id,
            provider: 'digitalocean',
            key: 'k',
          })) as unknown as CloudAccount[],
        testerPools: (): [] => [],
        providerOf: (account): CloudProvider => cloud(account),
      }),
      setting: (): undefined => undefined,
      budget: (): number => 200,
      spend: new CloudSpend({ now: (): number => clock.now }),
      onward: new OnwardConnections(),
      masterId: 'm0',
    })
    const insert = (
      id: string,
      account: string,
      state: string,
      destroyedAt: number | null,
    ): void => {
      database.db
        .prepare(
          `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,provider_id,created_at,expires_at,destroyed_at)
           VALUES(?,'key:k1','p','[]','{}','ubuntu','24.04','x64','digitalocean',?,'nyc3','s',1,1,1,0,'{}','inbound','k','k',?,'1',?,?,?)`,
        )
        .run(
          id,
          account,
          state,
          clock.now - 4 * 86_400_000,
          clock.now + 3_600_000,
          destroyedAt,
        )
    }
    insert('tm-liveaaaaaa', 'A', 'ready', null)
    insert('tm-oldccccccc', 'C', 'destroyed', clock.now - 3 * 86_400_000)
    const orphan = machines
      .reapSources()
      .find((source) => source.kind === 'testMachines orphan')!
    const reaped = async (): Promise<string[]> => {
      const due = await orphan.due(clock.now)
      for (const item of due) await orphan.reap(item)
      return due.map((item) => (item as { name: string }).name)
    }
    // The first look and the 5-minute listings: A only.
    assert.deepEqual(await reaped(), [])
    for (let i = 0; i < 11; i++) {
      clock.now += 5 * 60_000
      assert.deepEqual(await reaped(), [])
    }
    assert.deepEqual(listed, Array(12).fill('A'))
    // An hour after the first look: every account, C's orphan seen once.
    listed.length = 0
    clock.now += 5 * 60_000
    assert.deepEqual(await reaped(), [])
    assert.deepEqual(listed, ['A', 'C'])
    // The 5-minute listings between sweeps keep what C's listing found.
    for (let i = 0; i < 11; i++) {
      clock.now += 5 * 60_000
      assert.deepEqual(await reaped(), [])
    }
    assert.deepEqual(destroyed, [])
    // The next sweep sees it again: destroyed.
    listed.length = 0
    clock.now += 5 * 60_000
    assert.deepEqual(await reaped(), ['tm-orphancccc'])
    assert.deepEqual(listed, ['A', 'C'])
    assert.deepEqual(destroyed, ['C 31'])
    await machines.stop()
  })

  it('reaps an account’s orphan while another account does not answer, and fails the listing only when none answers', async () => {
    const clock = { now: Date.UTC(2026, 11, 2) }
    const database = new MasterDatabase(
      new DatabaseSync(':memory:'),
      () => clock.now,
    )
    const destroyed: string[] = []
    const answers = { value: true }
    const cloud = (account: string): CloudProvider =>
      ({
        list: async () => {
          await Promise.resolve()
          if (account === 'host:away' || !answers.value)
            throw new Error(`${account} is offline`)
          return [
            { id: '31', name: 'tm-orphancccc', status: 'active', tags: [] },
          ]
        },
        destroy: async (id: string) => {
          destroyed.push(`${account} ${id}`)
          await Promise.resolve()
        },
      }) as unknown as CloudProvider
    const machines = new TestMachines({
      database,
      providers: new MachineProviders({
        accounts: (): CloudAccount[] =>
          ['host:away', 'C'].map((id) => ({
            id,
            name: id,
            provider: 'digitalocean',
            key: 'k',
          })) as unknown as CloudAccount[],
        testerPools: (): [] => [],
        providerOf: (account): CloudProvider => cloud(account),
      }),
      setting: (): undefined => undefined,
      budget: (): number => 200,
      spend: new CloudSpend({ now: (): number => clock.now }),
      onward: new OnwardConnections(),
      masterId: 'm0',
    })
    for (const [id, account] of [
      ['tm-liveaaaaaa', 'host:away'],
      ['tm-liveccccc1', 'C'],
    ] as const)
      database.db
        .prepare(
          `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,provider_id,created_at,expires_at)
           VALUES(?,'key:k1','p','[]','{}','ubuntu','24.04','x64','digitalocean',?,'nyc3','s',1,1,1,0,'{}','inbound','k','k','ready',?,?,?)`,
        )
        .run(id, account, `p-${id}`, clock.now, clock.now + 3_600_000)
    const orphan = machines
      .reapSources()
      .find((source) => source.kind === 'testMachines orphan')!
    const reaped = async (): Promise<string[]> => {
      const due = await orphan.due(clock.now)
      for (const item of due) await orphan.reap(item)
      return due.map((item) => (item as { name: string }).name)
    }
    assert.deepEqual(await reaped(), [])
    clock.now += 5 * 60_000
    assert.deepEqual(await reaped(), ['tm-orphancccc'])
    assert.deepEqual(destroyed, ['C 31'])
    // With no account answering, the listing fails, for the reaper to log.
    answers.value = false
    clock.now += 5 * 60_000
    await assert.rejects(async () => await orphan.due(clock.now), /offline/)
    await machines.stop()
  })

  it('skips a machine a restore holds past its TTL, and reaps it on the tick after the resume', async () => {
    const clock = { now: Date.UTC(2026, 11, 2) }
    const database = new MasterDatabase(
      new DatabaseSync(':memory:'),
      () => clock.now,
    )
    const destroyed: string[] = []
    const cloud = {
      list: async () => await Promise.resolve([]),
      destroy: async (id: string) => {
        destroyed.push(id)
        await Promise.resolve()
      },
      get: async () => await Promise.resolve(undefined),
    } as unknown as CloudProvider
    const machines = new TestMachines({
      database,
      providers: new MachineProviders({
        accounts: (): CloudAccount[] =>
          [
            { id: 'a', name: 'a', provider: 'digitalocean', key: 'k' },
          ] as unknown as CloudAccount[],
        testerPools: (): [] => [],
        providerOf: (): CloudProvider => cloud,
      }),
      setting: (): undefined => undefined,
      budget: (): number => 200,
      spend: new CloudSpend({ now: (): number => clock.now }),
      onward: new OnwardConnections(),
      masterId: 'm0',
    })
    const reaper = new Reaper({ now: (): number => clock.now })
    for (const source of machines.reapSources()) reaper.register(source)
    database.db
      .prepare(
        `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,provider_id,created_at,expires_at)
         VALUES('tm-heldaaaaaa','key:k1','p','[]','{}','ubuntu','24.04','x64','digitalocean','a','nyc3','s',1,1,1,0,'{}','inbound','k','k','restoring','12',?,?)`,
      )
      .run(clock.now - 7_200_000, clock.now - 3_600_000)
    const state = (): string =>
      (
        database.db
          .prepare("SELECT state FROM test_machines WHERE id='tm-heldaaaaaa'")
          .get() as { state: string }
      ).state
    await reaper.tick()
    await reaper.tick()
    assert.equal(state(), 'restoring')
    assert.deepEqual(destroyed, [])
    // The restore puts it back, as resume writes it.
    assert.equal(
      await machines.resume('tm-heldaaaaaa', 'ready', { waitSsh: false }),
      'resumed',
    )
    await reaper.tick()
    assert.match(state(), /^destroy/)
    const audit = database.db
      .prepare(
        "SELECT target,via FROM audit WHERE action='testMachine.destroy'",
      )
      .all()
    assert.deepEqual(
      audit.map((row) => ({ ...row })),
      [{ target: 'tm-heldaaaaaa', via: 'reaper ttl' }],
    )
    await machines.stop()
  })
})
