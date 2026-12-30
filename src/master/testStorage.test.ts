import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, it } from 'mocha'
import type { TestSpaceCreated } from '../shared/api/testStorage.js'
import { FakeCloud } from '../test/fakeCloud.js'
import { FakeSpaces } from '../test/fakeSpaces.js'
import { Conflict, NotFound } from './api.js'
import { cloudAccountsArea, type CloudAccount } from './cloud/accounts.js'
import { ProviderError } from './cloud/digitalocean.js'
import { SpaceClient, SpaceError } from './cloud/spaces.js'
import { MasterDatabase } from './database.js'
import { MasterKeys } from './keys.js'
import { People } from './people.js'
import { Forbidden, localOperator, type Actor, type Role } from './roles.js'
import { resourceEventLines } from './resourceEvents.js'
import { Settings } from './settings.js'
import {
  asTestSpaceCors,
  asTestSpaceCorsChange,
  asTestStorageRequest,
  TestStorage,
  testStorageArea,
  TestStorageUnavailable,
  TestStorageUpstream,
  type TestStorageRow,
} from './testStorage.js'

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'ts-'))
const DO_KEY = 'dop_v1_' + 'e'.repeat(64)
const account = (id: string, provider = 'digitalocean'): CloudAccount =>
  ({
    id,
    name: id,
    provider,
    key: provider === 'digitalocean' ? DO_KEY : 'nmk_' + 'n'.repeat(20),
  }) as CloudAccount

describe('Test storage', function () {
  this.timeout(30_000)
  let clock: number
  let database: MasterDatabase
  let keys: MasterKeys
  let spaces: FakeSpaces
  let cloud: FakeCloud
  let accounts: CloudAccount[]
  let setting: Record<string, unknown> | undefined
  /** The master's system lines for test storage's audit rows. */
  let lines: string[]
  let waits: number
  /** Each wait's length, in order. */
  let waited: number[]
  /** While set, a wait advances the master's clock by its length. */
  let advance: boolean
  let onWait: ((signal?: AbortSignal) => Promise<void>) | undefined
  let logs: string[]
  /** While set, a request `holdWhen` matches (a check object's write by default) waits for it. */
  let hold: Promise<void> | undefined
  let holdWhen: (url: string, init?: RequestInit) => boolean
  /** Set once a held request is waiting. */
  let holding: boolean
  /** What the cloud budget answers a create. */
  let budget: string | undefined
  /** What reading the budget throws: a spend that cannot be read. */
  let budgetError: Error | undefined
  /** When set, the budget's read waits for it. */
  let budgetHold: Promise<void> | undefined
  let storage: TestStorage
  let mona: Actor
  let max: Actor
  let devon: Actor
  let boss: Actor

  const person = (name: string, role: Role): Actor => {
    const id = Number(
      database.db
        .prepare('INSERT INTO accounts(name,role,created_at) VALUES(?,?,0)')
        .run(name, role).lastInsertRowid,
    )
    return { role, accountId: id, label: `account:${id}` }
  }
  const keyOf = (creator: Actor, fields: Record<string, unknown>): Actor => {
    const made = keys.create(creator, fields)
    return keys.actor(keys.get(made.id)!)
  }
  const make = (
    route: {
      endpoint: (region: string) => string
      fetch: typeof fetch
      regions?: string[]
    } = {
      endpoint: () => spaces.endpoint,
      fetch: (async (url: string | URL, init?: RequestInit) =>
        await spaces.fetch(url, init)) as typeof fetch,
    },
    tickMs?: number,
  ): TestStorage =>
    new TestStorage({
      ...(tickMs == null ? {} : { tickMs }),
      master: database,
      masterId: 'm1',
      setting: () => setting,
      accounts: () => accounts,
      provider: (id) =>
        accounts.some((entry) => entry.id === id) ? cloud : undefined,
      budgetRefusal: async (): Promise<string | undefined> => {
        await (budgetHold ?? Promise.resolve())
        if (budgetError != null) throw budgetError
        return budget
      },
      spaces: {
        endpoint: route.endpoint,
        fetch: (async (url: string | URL, init?: RequestInit) => {
          if (hold != null && holdWhen(String(url), init)) {
            holding = true
            await hold
          }
          return await route.fetch(url, init)
        }) as typeof fetch,
        wait: async (ms, signal): Promise<void> => {
          waits++
          waited.push(ms)
          if (advance) clock += ms
          await onWait?.(signal)
        },
        regions: route.regions ?? ['sfo3'],
      },
      log: (line) => logs.push(line),
    })
  const create = async (
    actor: Actor,
    body: Record<string, unknown>,
  ): Promise<TestSpaceCreated> => {
    clock += 1000
    return await storage.create(actor, { region: 'sfo3', ...body })
  }
  const row = (name: string): TestStorageRow =>
    ({
      ...database.db
        .prepare('SELECT * FROM test_storage WHERE name=?')
        .get(name),
    }) as unknown as TestStorageRow
  const audit = (): string[] =>
    database.db
      .prepare(
        "SELECT action,target FROM audit WHERE action LIKE 'testStorage.%' ORDER BY id",
      )
      .all()
      .map((entry) => `${entry.action} ${entry.target}`)
  const keyNames = (): string[] =>
    [...spaces.keys.values()].map((key) => key.name).sort()
  const client = (created: TestSpaceCreated): SpaceClient =>
    new SpaceClient(
      { endpoint: spaces.endpoint, region: created.region },
      {
        accessKeyId: created.accessKeyId,
        secretAccessKey: created.secretAccessKey,
      },
      spaces.fetch,
    )
  const status = async (promise: Promise<unknown>): Promise<number> => {
    try {
      await promise
      return 0
    } catch (error) {
      return error instanceof SpaceError ? error.status : -1
    }
  }

  /** Lets the deferred system lines of the audit rows written so far be written. */
  const settle = async (): Promise<void> => {
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  }

  beforeEach(async () => {
    clock = 1_800_000_000_000
    database = new MasterDatabase(new DatabaseSync(':memory:'), () => clock)
    keys = new MasterKeys(database)
    spaces = new FakeSpaces()
    await spaces.start()
    cloud = new FakeCloud(root())
    cloud.spaces = spaces
    accounts = [account('e2e')]
    setting = undefined
    lines = []
    database.audited.add(
      resourceEventLines(database, (line) => {
        if (line.startsWith('testStorage.')) lines.push(line)
      }),
    )
    waits = 0
    waited = []
    advance = false
    onWait = undefined
    logs = []
    hold = undefined
    holdWhen = (url): boolean => /\/mason-check\//.test(url)
    holding = false
    budget = undefined
    budgetError = undefined
    budgetHold = undefined
    storage = make()
    mona = person('Mona', 'manager')
    max = person('Max', 'manager')
    devon = person('Devon', 'developer')
    boss = person('Boss', 'admin')
  })
  afterEach(async () => {
    await storage.stop()
    database.db.close()
    await spaces.close()
  })

  describe('create', () => {
    it('TS1 makes the Space and a key granted on it only, answers the secret once, and stores and audits no secret', async () => {
      const created = await create(mona, {
        name: 'ts-one',
        ttlHours: 2,
      })
      assert.deepEqual(Object.keys(created).sort(), [
        'accessKeyId',
        'bucketUrl',
        'createdAt',
        'endpoint',
        'expiresAt',
        'labels',
        'name',
        'owner',
        'region',
        'secretAccessKey',
      ])
      assert.equal(created.name, 'ts-one')
      assert.equal(created.endpoint, 'https://sfo3.digitaloceanspaces.com')
      assert.equal(
        created.bucketUrl,
        'https://ts-one.sfo3.digitaloceanspaces.com',
      )
      assert.equal(created.owner, mona.label)
      assert.equal(created.expiresAt - created.createdAt, 2 * 3_600_000)
      assert.notEqual(created.secretAccessKey, '')
      assert(spaces.buckets.has('ts-one'))
      assert.deepEqual(keyNames(), ['mason-ts-m1-ts-one'])
      assert.deepEqual(spaces.keys.get(created.accessKeyId)!.grants, ['ts-one'])
      const stored = row('ts-one')
      assert.equal(stored.state, 'ready')
      assert.equal(stored.key_id, created.accessKeyId)
      assert.equal(stored.owner_label, 'Mona')
      assert.equal(stored.account, 'e2e')
      const cells = (table: string): string[] =>
        database.db
          .prepare(`SELECT * FROM ${table}`)
          .all()
          .flatMap((entry) => Object.values(entry).map(String))
      for (const table of ['test_storage', 'audit'])
        assert(
          !cells(table).some((cell) => cell.includes(created.secretAccessKey)),
          table,
        )
      assert.deepEqual(audit(), [
        'testStorage.create ts-one',
        'testStorage.made ts-one',
        'testStorage.key ts-one',
        'testStorage.ready ts-one',
      ])
    })

    it('TS2 a scoped key reaches its own Space only, and cannot make a bucket', async () => {
      const a = await create(mona, { name: 'space-a' })
      const b = await create(max, { name: 'space-b' })
      const withA = client(a)
      assert.equal(
        await status(withA.put('space-b', 'x', Buffer.from('x'))),
        403,
      )
      assert.equal(await status(withA.get('space-b', 'x')), 403)
      assert.equal(await status(withA.keys('space-b')), 403)
      await withA.put('space-a', 'x', Buffer.from('hello'))
      assert.equal((await withA.get('space-a', 'x')).toString(), 'hello')
      assert.deepEqual(await withA.keys('space-a'), [{ key: 'x', size: 5 }])
      assert.equal(await status(withA.create('space-c')), 403)
      assert(!spaces.buckets.has('space-c'))
      assert.equal(
        await status(client(b).put('space-a', 'y', Buffer.from('y'))),
        403,
      )
    })

    it('TS3 refuses a bad name, a name in the table, and a Space it did not make, and names a default', async () => {
      await assert.rejects(create(mona, { name: 'Bad_Name' }), {
        message:
          'name is a Space name: 3 to 63 lowercase letters, digits and dashes',
      })
      await create(mona, { name: 'twice' })
      await assert.rejects(create(max, { name: 'twice' }), (error) => {
        assert(error instanceof Conflict)
        assert.equal(error.message, 'A test Space named twice already exists')
        return true
      })
      // The host's builds Space, made in the account by hand.
      spaces.buckets.set(
        'host-builds',
        new Map([['build.ipa', Buffer.from('ipa')]]),
      )
      const before = cloud.spacesCalls.length
      await assert.rejects(create(mona, { name: 'host-builds' }), (error) => {
        assert(error instanceof Conflict)
        assert.equal(
          error.message,
          'A Space named host-builds already exists in this account',
        )
        return true
      })
      assert(
        !cloud.spacesCalls
          .slice(before)
          .includes('create mason-ts-m1-host-builds'),
      )
      assert.equal(
        spaces.buckets.get('host-builds')!.get('build.ipa')!.toString(),
        'ipa',
      )
      assert.equal(row('host-builds').state, 'deleted')
      spaces.taken.add('elsewhere')
      await assert.rejects(create(mona, { name: 'elsewhere' }), {
        message:
          'The Space name elsewhere is taken by another account; choose another',
      })
      assert.equal(row('elsewhere').state, 'deleted')
      assert.equal(row('elsewhere').delete_reason, 'failedCreate')
      assert(audit().includes('testStorage.deleted elsewhere failedCreate'))
      const named = await create(mona, {})
      assert.match(named.name, /^mason-ts-[0-9a-f]{16}$/)
      // A bucket this account owns in a way exists missed is never adopted.
      spaces.buckets.set('raced', new Map())
      const exists = SpaceClient.prototype.exists
      SpaceClient.prototype.exists = async (): Promise<boolean> => false
      try {
        await assert.rejects(create(mona, { name: 'raced' }), {
          message: 'A Space named raced already exists in this account',
        })
      } finally {
        SpaceClient.prototype.exists = exists
      }
      assert(spaces.buckets.has('raced'))
      assert.equal(row('raced').made, 0)
      // Each change of made is audited, so the debounced backup holds it.
      assert.deepEqual(
        audit().filter((line) => line.split(' ')[1] === 'raced'),
        [
          'testStorage.create raced',
          'testStorage.made raced',
          'testStorage.unmade raced',
          'testStorage.deleted raced failedCreate',
        ],
      )
      assert.equal(row('twice').made, 1)
    })

    it('TS3b refuses a name the account holds in another region, and answers a name another account holds without waiting', async () => {
      const nyc3 = new FakeSpaces('nyc3', spaces.keys)
      await nyc3.start()
      try {
        cloud.otherSpaces = [nyc3]
        storage = make({
          ...FakeSpaces.route([spaces, nyc3]),
          regions: ['sfo3', 'nyc3'],
        })
        // The host's builds Space, in nyc3; a key granted on its name would reach it.
        nyc3.buckets.set(
          'host-builds',
          new Map([['build.ipa', Buffer.from('ipa')]]),
        )
        await assert.rejects(
          create(mona, { name: 'host-builds', region: 'sfo3' }),
          (error) => {
            assert(error instanceof Conflict)
            assert.equal(
              error.message,
              'A Space named host-builds already exists in this account',
            )
            return true
          },
        )
        assert(!spaces.buckets.has('host-builds'))
        assert.equal(
          nyc3.buckets.get('host-builds')!.get('build.ipa')!.toString(),
          'ipa',
        )
        assert.deepEqual(keyNames(), [])
        assert.equal(row('host-builds').state, 'deleted')
        assert.equal(row('host-builds').made, 0)
        // Free in both regions: made in its own.
        await create(mona, { name: 'both-free', region: 'nyc3' })
        assert(
          nyc3.buckets.has('both-free') && !spaces.buckets.has('both-free'),
        )
        // Another region that cannot answer is logged and does not stop a create.
        nyc3.failNext.set('HeadBucket', 1)
        logs.length = 0
        await create(mona, { name: 'nyc3-down', region: 'sfo3' })
        assert(spaces.buckets.has('nyc3-down'))
        assert.equal(row('nyc3-down').state, 'ready')
        assert.equal(nyc3.failNext.get('HeadBucket'), 0)
        const said = logs.filter((line) => line.includes('could not say'))
        assert.equal(said.length, 1)
        assert.match(
          said[0]!,
          /^Test Space nyc3-down: nyc3 could not say whether it holds the name: Space mason-probe-[0-9a-f]{24}: 500$/,
        )
      } finally {
        await nyc3.close()
      }
      // Another account's name: the new setup key's refusals are waited out
      // on a probe, then the name's lasting 403 answers at once.
      storage = make()
      spaces.taken.add('theirs')
      const original = cloud.createSpacesKey.bind(cloud)
      cloud.createSpacesKey = async (
        name,
        grants,
      ): Promise<{ id: string; secret: string }> => {
        spaces.newKeyRefusals = name.startsWith('mason-tss-') ? 2 : 0
        try {
          return await original(name, grants)
        } finally {
          spaces.newKeyRefusals = 0
        }
      }
      waits = 0
      await assert.rejects(create(mona, { name: 'theirs' }), {
        message:
          'The Space name theirs is taken by another account; choose another',
      })
      assert.equal(waits, 2)
    })

    it('TS3c a setup key the create cannot delete is logged, not the create’s failure, and its teardown deletes it', async () => {
      const remove = cloud.deleteSpacesKey.bind(cloud)
      let failing = true
      cloud.deleteSpacesKey = async (id): Promise<void> => {
        if (failing && spaces.keys.get(id)?.name.endsWith('-setup') === true)
          throw new Error('key delete failed')
        await remove(id)
      }
      try {
        logs.length = 0
        await create(mona, { name: 'kept-setup' })
        assert.equal(row('kept-setup').state, 'ready')
        assert.deepEqual(logs, [
          "Setup key mason-tss-m1-kept-setup-setup could not be deleted; the Space's teardown deletes it: key delete failed",
        ])
        // A name the account holds still answers 409, not the key's failure.
        spaces.buckets.set('held-setup', new Map())
        await assert.rejects(create(mona, { name: 'held-setup' }), {
          message: 'A Space named held-setup already exists in this account',
        })
        assert.deepEqual(keyNames(), [
          'mason-ts-m1-kept-setup',
          'mason-tss-m1-held-setup-setup',
          'mason-tss-m1-kept-setup-setup',
        ])
      } finally {
        failing = false
      }
      storage.delete(mona, 'kept-setup')
      await storage.idle()
      assert.equal(row('kept-setup').state, 'deleted')
      assert.deepEqual(keyNames(), ['mason-tss-m1-held-setup-setup'])
    })

    it('TS4 checks the region and the TTL, and defaults the TTL', async () => {
      await assert.rejects(create(mona, { region: 'xyz1' }), {
        message:
          'region is one of sfo3, nyc3, ams3, fra1, lon1, sgp1, syd1, blr1, tor1, atl1',
      })
      for (const ttlHours of [0, 1.5, 721])
        await assert.rejects(create(mona, { ttlHours }), {
          message: 'ttlHours is a whole number from 1 to 720',
        })
      setting = { maxTtlHours: 200 }
      await assert.rejects(create(mona, { ttlHours: 201 }), {
        message: 'ttlHours is a whole number from 1 to 200',
      })
      assert.throws(() => asTestStorageRequest('text', 720), {
        message: 'The request is an object',
      })
      const made = await create(mona, { name: 'default-ttl' })
      const stored = row('default-ttl')
      assert.equal(stored.expires_at - stored.created_at, 168 * 3_600_000)
      assert.equal(made.expiresAt, stored.expires_at)
      assert.equal(
        database.db.prepare('SELECT COUNT(*) n FROM test_storage').get()!.n,
        1,
      )
    })

    it('TS5 holds at most maxSpaces alive, deleting ones included', async () => {
      setting = { maxSpaces: 2 }
      await create(mona, { name: 'cap-one' })
      await create(mona, { name: 'cap-two' })
      const third = (): Promise<unknown> => create(mona, { name: 'cap-three' })
      await assert.rejects(third(), (error) => {
        assert(error instanceof Conflict)
        assert.equal(
          error.message,
          'Test storage is at its limit of 2 Spaces; delete one first',
        )
        return true
      })
      assert.equal(
        database.db.prepare('SELECT COUNT(*) n FROM test_storage').get()!.n,
        2,
      )
      database.db
        .prepare("UPDATE test_storage SET state='deleting' WHERE name=?")
        .run('cap-one')
      await assert.rejects(third(), /at its limit of 2 Spaces/)
      database.db
        .prepare("UPDATE test_storage SET state='deleted' WHERE name=?")
        .run('cap-one')
      await third()
    })

    it('TS6 makes Spaces in the only DigitalOcean account, or the one testStorage.account names', async () => {
      accounts = []
      await assert.rejects(create(mona, { name: 'no-account' }), (error) => {
        assert(error instanceof Conflict)
        assert.equal(
          error.message,
          'No DigitalOcean account for test storage: set testStorage.account',
        )
        return true
      })
      accounts = [account('first'), account('second'), account('mac', 'nomac')]
      await assert.rejects(
        create(mona, { name: 'two-accounts' }),
        /No DigitalOcean account for test storage/,
      )
      setting = { account: 'second' }
      await create(mona, { name: 'in-second' })
      assert.equal(row('in-second').account, 'second')
      setting = { account: 'gone' }
      await assert.rejects(create(mona, { name: 'gone-account' }), {
        message:
          'testStorage.account names gone, which is not a DigitalOcean account',
      })
      setting = { account: 'second' }
      const provider = cloud.createSpacesKey
      // @ts-expect-error a provider without Spaces keys
      cloud.createSpacesKey = undefined
      try {
        await assert.rejects(create(mona, { name: 'no-keys' }), {
          message: 'Account second cannot make Spaces keys',
        })
      } finally {
        cloud.createSpacesKey = provider
      }
      const area = testStorageArea(() => accounts)
      for (const id of ['mac', 'unknown'])
        assert.throws(
          () =>
            area.validate({ account: id }, undefined, {
              actor: localOperator,
              now: clock,
            }),
          { message: `account ${id} is not a DigitalOcean cloud account` },
        )
    })
  })

  describe('rollback', () => {
    /** The scoped key creates `failScopedKey` refused. */
    let scopedTries = 0
    const failScopedKey = (): void => {
      scopedTries = 0
      const original = cloud.createSpacesKey.bind(cloud)
      cloud.createSpacesKey = async (
        name,
        grants,
      ): Promise<{ id: string; secret: string }> => {
        if (name.startsWith('mason-ts-') && ++scopedTries > 0)
          throw new ProviderError(
            'DigitalOcean POST /spaces/keys: 500 down',
            'unavailable',
          )
        return await original(name, grants)
      }
    }

    it('TS7 a key the provider will not make removes the Space, ends the row failedCreate, and is a 502', async () => {
      failScopedKey()
      await assert.rejects(create(mona, { name: 'no-key' }), (error) => {
        assert(error instanceof TestStorageUpstream)
        assert.equal(
          error.message,
          'Test Space no-key could not be made: DigitalOcean POST /spaces/keys: 500 down',
        )
        return true
      })
      // Four tries, 2, 4 and 8 s apart, before the 502.
      assert.equal(scopedTries, 4)
      assert.deepEqual(waited, [2_000, 4_000, 8_000])
      assert(!spaces.buckets.has('no-key'))
      assert.deepEqual(keyNames(), [])
      assert.equal(row('no-key').state, 'deleted')
      assert.equal(row('no-key').delete_reason, 'failedCreate')
      assert.deepEqual(audit(), [
        'testStorage.create no-key',
        'testStorage.made no-key',
        'testStorage.deleted no-key failedCreate',
      ])
    })

    it('TS8 a key that never works is deleted with the Space after 12 tries', async () => {
      const original = cloud.createSpacesKey.bind(cloud)
      cloud.createSpacesKey = async (
        name,
        grants,
      ): Promise<{ id: string; secret: string }> => {
        spaces.newKeyRefusals = name.startsWith('mason-ts-') ? 100 : 0
        try {
          return await original(name, grants)
        } finally {
          spaces.newKeyRefusals = 0
        }
      }
      await assert.rejects(
        create(mona, { name: 'never-works' }),
        TestStorageUpstream,
      )
      assert.equal(waits, 11)
      assert(!spaces.buckets.has('never-works'))
      assert.deepEqual(keyNames(), [])
      assert.equal(row('never-works').state, 'deleted')
    })

    it('TS9a a bucket PUT whose answer is lost is still removed, and so is a key whose answer is lost', async () => {
      // DigitalOcean makes the bucket; the answer never arrives.
      const route = (async (url: string | URL, init?: RequestInit) => {
        const response = await spaces.fetch(url, init)
        if (init?.method === 'PUT' && String(url).endsWith('/lost-put'))
          throw new Error('The operation was aborted due to timeout')
        return response
      }) as typeof fetch
      storage = make({ endpoint: () => spaces.endpoint, fetch: route })
      await assert.rejects(create(mona, { name: 'lost-put' }), {
        message:
          'Test Space lost-put could not be made: The operation was aborted due to timeout',
      })
      assert(!spaces.buckets.has('lost-put'))
      assert.equal(row('lost-put').state, 'deleted')
      assert.equal(row('lost-put').delete_reason, 'failedCreate')
      assert.deepEqual(keyNames(), [])
      // DigitalOcean makes the scoped key; the answer never arrives.
      const original = cloud.createSpacesKey.bind(cloud)
      cloud.createSpacesKey = async (
        name,
        grants,
      ): Promise<{ id: string; secret: string }> => {
        const made = await original(name, grants)
        if (name.startsWith('mason-ts-'))
          throw new ProviderError(
            'DigitalOcean POST /spaces/keys: timed out',
            'unavailable',
          )
        return made
      }
      await assert.rejects(
        create(mona, { name: 'lost-key' }),
        TestStorageUpstream,
      )
      assert.deepEqual(keyNames(), [])
      assert(!spaces.buckets.has('lost-key'))
      assert.equal(row('lost-key').state, 'deleted')
    })

    it('TS9 a rollback that cannot delete the Space leaves the row deleting for the reaper', async () => {
      failScopedKey()
      spaces.failNext.set('DeleteBucket', 1)
      await assert.rejects(create(mona, { name: 'stuck' }), TestStorageUpstream)
      const stuck = row('stuck')
      assert.equal(stuck.state, 'deleting')
      assert.equal(stuck.delete_reason, 'failedCreate')
      assert.match(stuck.error!, /Deleting Space stuck/)
      assert.equal(stuck.next_attempt_at, null)
      assert(spaces.buckets.has('stuck'))
      assert(audit().includes('testStorage.rollbackFailed stuck'))
      assert(logs.some((line) => line.includes('stuck could not be rolled')))
    })
  })

  describe('transient failures', () => {
    const tries = (name: string): number =>
      cloud.spacesCalls.filter((call) => call === `create ${name}`).length

    it('U17 a dropped bucket PUT is retried, one whose bucket was made or whose answer was cut off too; a first BucketAlreadyOwnedByYou is still 409; another region down adds no wait', async () => {
      // Dropped before it took effect.
      spaces.dropNext.set('CreateBucket', { count: 1, after: false })
      const dropped = await create(mona, { name: 'drop-put' })
      assert.equal(dropped.name, 'drop-put')
      assert.equal(row('drop-put').state, 'ready')
      assert(spaces.buckets.has('drop-put'))
      assert.deepEqual(waited, [2_000])
      assert(
        logs.includes(
          'Test Space drop-put: the bucket PUT failed (fetch failed); trying again in 2 s',
        ),
        logs.join('\n'),
      )
      // Its answer cut off while the body was read; the key check's too.
      waited.length = 0
      spaces.cutNext.set('CreateBucket', 1)
      spaces.cutNext.set('GetObject', 1)
      const cut = await create(mona, { name: 'cut-put' })
      assert.equal(row('cut-put').state, 'ready')
      assert.deepEqual(waited, [2_000, 2_000])
      for (const failed of [
        'the bucket PUT failed (Could not make Space cut-put: 500 (its answer was cut off))',
        'the key check failed (Reading KEY: 500 (its answer was cut off))',
      ])
        assert(
          logs
            .map((line) => line.replace(/Reading \S+:/, 'Reading KEY:'))
            .includes(`Test Space cut-put: ${failed}; trying again in 2 s`),
          logs.join('\n'),
        )
      await client(cut).put('cut-put', 'a', Buffer.from('a'))
      // Made, and only its answer lost: the retry's BucketAlreadyOwnedByYou is this create's bucket.
      spaces.dropNext.set('CreateBucket', { count: 1, after: true })
      const lost = await create(mona, { name: 'lost-answer' })
      assert.equal(row('lost-answer').state, 'ready')
      assert.equal(row('lost-answer').made, 1)
      assert(spaces.buckets.has('lost-answer'))
      assert(!audit().includes('testStorage.unmade lost-answer'))
      await client(lost).put('lost-answer', 'a', Buffer.from('a'))
      // On a first try it is still someone else's bucket: 409, and left alone.
      const raced = (async (url: string | URL, init?: RequestInit) => {
        if (init?.method === 'PUT' && String(url).endsWith('/raced-put'))
          spaces.buckets.set('raced-put', new Map([['x', Buffer.from('x')]]))
        return await spaces.fetch(url, init)
      }) as typeof fetch
      storage = make({ endpoint: () => spaces.endpoint, fetch: raced })
      waited.length = 0
      await assert.rejects(create(mona, { name: 'raced-put' }), (error) => {
        assert(error instanceof Conflict)
        assert.equal(
          error.message,
          'A Space named raced-put already exists in this account',
        )
        return true
      })
      assert.deepEqual(waited, [])
      assert.equal(spaces.buckets.get('raced-put')!.size, 1)
      assert.equal(row('raced-put').made, 0)
      // Another region that answers 503 on every try is asked once, with no wait.
      const nyc3 = new FakeSpaces('nyc3', spaces.keys)
      await nyc3.start()
      try {
        cloud.otherSpaces = [nyc3]
        storage = make({
          ...FakeSpaces.route([spaces, nyc3]),
          regions: ['sfo3', 'nyc3'],
        })
        nyc3.failNext.set('HeadBucket', { count: 100, status: 503 })
        logs.length = 0
        await create(mona, { name: 'nyc3-503', region: 'sfo3' })
        assert.equal(row('nyc3-503').state, 'ready')
        assert.deepEqual(waited, [])
        assert.deepEqual(nyc3.failNext.get('HeadBucket'), {
          count: 99,
          status: 503,
        })
        assert.deepEqual(
          logs.filter((line) => line.includes('could not say')).length,
          1,
        )
      } finally {
        await nyc3.close()
      }
    })

    it('U17 a retried bucket PUT takes a BucketAlreadyOwnedByYou for its own only after a try that may have made it: after refusals alone it is 409, and the bucket is left alone', async () => {
      /** Someone else makes the bucket while the create waits to retry. */
      const racing = (name: string): void => {
        onWait = async (): Promise<void> => {
          spaces.buckets.set(name, new Map([['x', Buffer.from('x')]]))
        }
      }
      for (const [name, status, code] of [
        ['raced-429', 429, 'TooManyRequests'],
        ['raced-503', 503, 'SlowDown'],
      ] as const) {
        waited.length = 0
        racing(name)
        spaces.failNext.set('CreateBucket', { count: 1, status, code })
        await assert.rejects(create(mona, { name }), (error) => {
          assert(error instanceof Conflict)
          assert.equal(
            error.message,
            `A Space named ${name} already exists in this account`,
          )
          return true
        })
        assert.deepEqual(waited, [2_000], name)
        assert.equal(row(name).made, 0)
        assert.equal(row(name).state, 'deleted')
        assert.equal(spaces.buckets.get(name)!.size, 1)
      }
      // A refusal whose body was cut off is one still: its status had
      // arrived. A cut-off 409 is asked again for its code.
      for (const status of [429, 503, 409]) {
        const name = `raced-cut-${status}`
        waited.length = 0
        racing(name)
        spaces.cutNext.set('CreateBucket', { count: 1, status })
        await assert.rejects(create(mona, { name }), (error) => {
          assert(error instanceof Conflict)
          assert.equal(
            error.message,
            `A Space named ${name} already exists in this account`,
          )
          return true
        })
        assert.deepEqual(waited, [2_000], name)
        assert.equal(row(name).made, 0)
        assert.equal(row(name).state, 'deleted')
        assert.equal(spaces.buckets.get(name)!.size, 1)
      }
      // Refused on every try: the rollback leaves another's bucket alone too.
      racing('raced-last')
      spaces.failNext.set('CreateBucket', {
        count: 4,
        status: 503,
        code: 'SlowDown',
      })
      await assert.rejects(
        create(mona, { name: 'raced-last' }),
        TestStorageUpstream,
      )
      assert.equal(row('raced-last').made, 0)
      assert.equal(spaces.buckets.get('raced-last')!.size, 1)
      // A 500, 502 or 504, or a lost answer, may follow a PUT that applied;
      // a refusal after it does not change that.
      for (const status of [500, 502, 504]) {
        const name = `made-${status}`
        onWait = async (): Promise<void> => {
          if (!spaces.buckets.has(name)) spaces.buckets.set(name, new Map())
        }
        spaces.failNext.set('CreateBucket', { count: 1, status })
        await create(mona, { name })
        assert.equal(row(name).state, 'ready')
        assert.equal(row(name).made, 1)
      }
      // So may a 500 whose body was cut off.
      onWait = async (): Promise<void> => {
        spaces.buckets.set('made-cut-500', new Map())
      }
      spaces.cutNext.set('CreateBucket', 1)
      await create(mona, { name: 'made-cut-500' })
      assert.equal(row('made-cut-500').state, 'ready')
      assert.equal(row('made-cut-500').made, 1)
      // A lost answer that made it, then a cut-off 409: the third try's
      // BucketAlreadyOwnedByYou is still this create's bucket.
      spaces.dropNext.set('CreateBucket', { count: 1, after: true })
      onWait = async (): Promise<void> => {
        if (spaces.dropNext.get('CreateBucket')?.count === 0) {
          spaces.dropNext.delete('CreateBucket')
          spaces.cutNext.set('CreateBucket', { count: 1, status: 409 })
        }
      }
      waited.length = 0
      await create(mona, { name: 'lost-then-cut' })
      assert.deepEqual(waited, [2_000, 4_000])
      assert.equal(row('lost-then-cut').state, 'ready')
      assert.equal(row('lost-then-cut').made, 1)
      onWait = async (): Promise<void> => {
        if (spaces.dropNext.get('CreateBucket')?.count === 0) {
          spaces.dropNext.delete('CreateBucket')
          spaces.failNext.set('CreateBucket', {
            count: 1,
            status: 503,
            code: 'SlowDown',
          })
        }
      }
      spaces.dropNext.set('CreateBucket', { count: 1, after: true })
      waited.length = 0
      await create(mona, { name: 'lost-then-503' })
      assert.deepEqual(waited, [2_000, 4_000])
      assert.equal(row('lost-then-503').state, 'ready')
    })

    it('U17 a key check tried again leaves no check object behind', async () => {
      // The object is written and read, and its delete fails.
      spaces.failNext.set('DeleteObject', 1)
      await create(mona, { name: 'check-delete' })
      assert.deepEqual(waited, [2_000])
      assert.deepEqual([...spaces.buckets.get('check-delete')!.keys()], [])
      // The object is written, and the write's answer is lost.
      waited.length = 0
      spaces.dropNext.set('PutObject', { count: 1, after: true })
      await create(mona, { name: 'check-put' })
      assert.deepEqual(waited, [2_000])
      assert.deepEqual([...spaces.buckets.get('check-put')!.keys()], [])
    })

    it('U18 a key create that answers 500 twice works on the third try; a dropped answer that made a key leaves one the delete removes by name', async () => {
      cloud.createSpacesKeyFaults = ['500', '500']
      await create(mona, { name: 'key-500' })
      assert.equal(row('key-500').state, 'ready')
      assert.equal(tries('mason-tss-m1-key-500-setup'), 3)
      assert.deepEqual(waited, [2_000, 4_000])
      assert(
        logs.includes(
          'Test Space key-500: the setup key failed (DigitalOcean POST /spaces/keys: 500 Server Error); trying again in 2 s',
        ),
      )
      // The scoped key's own create, likewise.
      cloud.createSpacesKeyFaults = ['ok', '500', '500']
      await create(mona, { name: 'scoped-500' })
      assert.equal(tries('mason-ts-m1-scoped-500'), 3)
      // The first try made a key, and its answer was lost.
      cloud.createSpacesKeyFaults = ['ok', 'drop-after']
      const created = await create(mona, { name: 'two-keys' })
      assert.equal(
        keyNames().filter((name) => name === 'mason-ts-m1-two-keys').length,
        2,
      )
      assert.equal(row('two-keys').key_id, created.accessKeyId)
      await client(created).put('two-keys', 'a', Buffer.from('a'))
      storage.delete(mona, 'two-keys')
      await storage.teardown(row('two-keys'), 'deleted', mona)
      assert.equal(row('two-keys').state, 'deleted')
      assert(!keyNames().includes('mason-ts-m1-two-keys'))
      assert(!spaces.buckets.has('two-keys'))
    })

    it('U19 four 500s roll the create back as a 502; a 403 is a 502 at once; a create whose calls all hang stops retrying at its 120 s deadline', async () => {
      spaces.failNext.set('CreateBucket', 4)
      await assert.rejects(create(mona, { name: 'put-500' }), (error) => {
        assert(error instanceof TestStorageUpstream)
        assert.equal(
          error.message,
          'Test Space put-500 could not be made: Could not make Space put-500: InternalError',
        )
        return true
      })
      assert.deepEqual(waited, [2_000, 4_000, 8_000])
      assert(!spaces.buckets.has('put-500'))
      assert.deepEqual(keyNames(), [])
      assert.equal(row('put-500').state, 'deleted')
      assert.equal(row('put-500').delete_reason, 'failedCreate')
      // A refusal is not retried.
      waited.length = 0
      cloud.createSpacesKeyFaults = ['ok', '403']
      await assert.rejects(create(mona, { name: 'key-403' }), (error) => {
        assert(error instanceof TestStorageUpstream)
        assert.match(
          error.message,
          /^Test Space key-403 could not be made: DigitalOcean POST \/spaces\/keys: 403 /,
        )
        return true
      })
      assert.equal(tries('mason-ts-m1-key-403'), 1)
      assert.deepEqual(waited, [])
      assert.equal(row('key-403').state, 'deleted')
      // Every DigitalOcean call runs to its 60 s timeout, then fails.
      cloud = new FakeCloud(root(), {
        now: (): number => clock,
        wait: async (ms): Promise<void> => {
          clock += ms
        },
      })
      cloud.spaces = spaces
      cloud.hang = true
      cloud.createSpacesKeyFaults = Array(20).fill('500')
      let listings = 0
      cloud.spacesKeys = async (): Promise<
        Array<{ id: string; name: string }>
      > => {
        listings++
        clock += 60_000
        throw new ProviderError(
          'DigitalOcean is unreachable: fetch failed',
          'unavailable',
        )
      }
      advance = true
      waited.length = 0
      const asked = clock + 1000
      await assert.rejects(create(mona, { name: 'hangs' }), TestStorageUpstream)
      const answered = clock - asked
      // Tries at 0 and 62 s; a third would start at 126 s, past the deadline.
      assert.equal(tries('mason-tss-m1-hangs-setup'), 2)
      assert.deepEqual(waited, [2_000])
      // The rollback's one listing, with no retries, fails by 240 s.
      assert.equal(listings, 1)
      assert.equal(answered, 182_000)
      assert.equal(row('hangs').state, 'deleting')
      assert.equal(row('hangs').delete_reason, 'failedCreate')
    })

    it('U20 a setup key retries a 5xx at create only: a failed teardown waits for its row’s backoff, one lost answer leaves no key behind, and a pass tries each Space once', async () => {
      const makes = (name: string): number =>
        tries(`mason-tss-m1-${name}-setup`)
      const torn = await create(mona, { name: 'torn' })
      assert.equal(makes('torn'), 1)
      // The key is made and its answer lost: the teardown fails at once.
      cloud.createSpacesKeyFaults = ['drop-after']
      storage.delete(mona, torn.name)
      await storage.teardown(row('torn'), 'deleted', mona)
      assert.equal(row('torn').state, 'deleting')
      assert.match(row('torn').error!, /DigitalOcean is unreachable/)
      assert.equal(row('torn').next_attempt_at, clock + 60_000)
      assert.equal(makes('torn'), 2)
      assert.deepEqual(waited, [])
      assert.deepEqual(keyNames(), ['mason-tss-m1-torn-setup'])
      // The next attempt's listing finds that key: none is left.
      clock += 60_000
      await storage.pass()
      assert.equal(row('torn').state, 'deleted')
      assert.deepEqual(keyNames(), [])

      // The usage pass's is tried once, and so is each due Space's.
      for (const name of ['due-a', 'due-b']) await create(mona, { name })
      clock += 3_600_000
      for (const name of ['due-a', 'due-b']) {
        database.db
          .prepare('UPDATE test_storage SET expires_at=? WHERE name=?')
          .run(clock, name)
      }
      waited.length = 0
      cloud.createSpacesKeyFaults = ['500', '500', '500']
      await storage.pass()
      assert.equal(tries('mason-tsu-m1-e2e-setup'), 1)
      assert.deepEqual([makes('due-a'), makes('due-b')], [2, 2])
      assert.deepEqual(waited, [])
      assert.equal(row('due-a').state, 'deleting')
      assert.equal(row('due-b').state, 'deleting')

      // The rollback's setup key gets one try: the row is left for the reaper.
      cloud.createSpacesKeyFaults = ['ok', '403', '500']
      await assert.rejects(
        create(mona, { name: 'no-rollback' }),
        TestStorageUpstream,
      )
      assert.equal(makes('no-rollback'), 2)
      assert.equal(row('no-rollback').state, 'deleting')
      assert.match(row('no-rollback').error!, /500 Server Error/)
      assert(spaces.buckets.has('no-rollback'))
    })

    it('U21 a stop ends a create’s retry wait and starts no other try: the create is rolled back', async () => {
      let waiting: (() => void) | undefined
      const reached = new Promise<void>((resolve) => (waiting = resolve))
      onWait = async (signal): Promise<void> => {
        waiting!()
        await new Promise<void>((resolve) =>
          signal!.addEventListener('abort', () => resolve(), { once: true }),
        )
      }
      cloud.createSpacesKeyFaults = ['500']
      const creating = create(mona, { name: 'stopping' })
      const failed = assert.rejects(creating, (error) => {
        assert(error instanceof TestStorageUpstream)
        assert.match(error.message, /500 Server Error/)
        return true
      })
      await reached
      await storage.stop()
      await failed
      assert.equal(tries('mason-tss-m1-stopping-setup'), 1)
      assert.equal(row('stopping').state, 'deleted')
      assert.equal(row('stopping').delete_reason, 'failedCreate')
      assert.deepEqual(keyNames(), [])
    })
  })

  describe('a create in flight', () => {
    let release: () => void
    const held = (): void => {
      hold = new Promise((resolve) => {
        release = (): void => {
          hold = undefined
          resolve()
        }
      })
    }
    const until = async (check: () => boolean): Promise<void> => {
      for (let tries = 0; !check(); tries++) {
        if (tries > 500) throw new Error('timed out')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }

    it('TS10 writes the key id before the check, refuses a delete meanwhile, and finishes ready', async () => {
      held()
      const creating = create(mona, { name: 'in-flight' })
      await until(() => row('in-flight').key_id != null)
      assert.equal(row('in-flight').state, 'creating')
      assert(audit().includes('testStorage.key in-flight'))
      assert.throws(
        () => storage.delete(mona, 'in-flight'),
        (error) => {
          assert(error instanceof Conflict)
          assert.equal(
            error.message,
            'Test Space in-flight is still being created; delete it once the create ends',
          )
          return true
        },
      )
      assert.equal(row('in-flight').state, 'creating')
      release()
      const created = await creating
      assert.equal(created.name, 'in-flight')
      assert.equal(row('in-flight').state, 'ready')
    })

    it('TS11 a row moved off creating meanwhile fails the create and removes its key and Space', async () => {
      held()
      const creating = create(mona, { name: 'moved' })
      await until(() => row('moved').key_id != null)
      database.db
        .prepare("UPDATE test_storage SET state='deleting' WHERE name='moved'")
        .run()
      release()
      await assert.rejects(creating, (error) => {
        assert(error instanceof Conflict)
        assert.equal(
          error.message,
          'Test Space moved was deleted while it was being created',
        )
        return true
      })
      assert(!keyNames().includes('mason-ts-m1-moved'))
      assert(!spaces.buckets.has('moved'))
      assert.equal(row('moved').state, 'deleting')
    })
  })

  describe('callers, visibility and delete', () => {
    it('TS12 refuses callers the policy refuses, and callers that are not a person or a key', async () => {
      await assert.rejects(create(devon, {}), {
        message: 'Not allowed for the developer role',
      })
      const builds = keyOf(mona, {
        role: 'manager',
        name: 'builds',
        permissions: ['builds.read'],
      })
      await assert.rejects(create(builds, {}), {
        message: "This key's permission list does not include testStorage.use",
      })
      const ci = keyOf(mona, {
        role: 'manager',
        name: 'ci',
        projects: ['fixture'],
        permissions: ['testStorage.use'],
      })
      const made = await create(ci, { name: 'from-ci' })
      assert.equal(made.owner, ci.label)
      assert.equal(row('from-ci').owner_label, 'ci')
      for (const actor of [
        localOperator,
        { role: 'manager', accountId: mona.accountId, label: 'host:1' },
      ] as Actor[]) {
        await assert.rejects(create(actor, {}), (error) => {
          assert(error instanceof Forbidden)
          assert.equal(error.message, 'This caller cannot use test storage')
          return true
        })
        assert.throws(() => storage.list(actor), Forbidden)
      }
    })

    it('TS13 a caller sees and deletes its own, its account’s and its sibling keys’ Spaces; an admin every one', async () => {
      const k1 = keyOf(mona, { role: 'manager', name: 'mona-ci' })
      const k1b = keyOf(mona, { role: 'manager', name: 'mona-other' })
      const m2key = keyOf(max, { role: 'manager', name: 'max-ci' })
      const orphan = keyOf(localOperator, { role: 'manager', name: 'orphan' })
      await create(mona, { name: 'sp1' })
      await create(k1, { name: 'sp2' })
      await create(max, { name: 'sp3' })
      await create(orphan, { name: 'sp5' })
      const names = (actor: Actor, deleted = false): string[] =>
        storage.list(actor, { deleted }).map((space) => space.name)
      assert.deepEqual(names(mona), ['sp2', 'sp1'])
      assert.deepEqual(names(max), ['sp3'])
      assert.deepEqual(names(boss), ['sp5', 'sp3', 'sp2', 'sp1'])
      assert.deepEqual(names(k1b), ['sp2', 'sp1'])
      assert.equal(storage.get(k1b, 'sp2').name, 'sp2')
      assert.deepEqual(names(m2key), ['sp3'])
      assert.throws(() => storage.get(m2key, 'sp2'), NotFound)
      assert.deepEqual(names(orphan), ['sp5'])
      assert.throws(() => storage.get(mona, 'sp5'), NotFound)
      const shown = JSON.stringify([
        storage.list(boss),
        storage.get(mona, 'sp1'),
      ])
      for (const field of ['accessKeyId', 'secretAccessKey', 'key_id'])
        assert(!shown.includes(field), field)
      assert.throws(() => storage.get(max, 'sp1'), {
        message: 'No test Space named sp1',
      })
      assert.throws(() => storage.delete(max, 'sp1'), NotFound)
      assert.equal(row('sp1').state, 'ready')
      spaces.calls.length = 0
      const deleting = storage.delete(mona, 'sp2')
      assert.equal(deleting.state, 'deleting')
      await storage.idle()
      const keyAt = spaces.calls.indexOf('DeleteKey mason-ts-m1-sp2')
      assert(keyAt !== -1, spaces.calls.join(', '))
      assert(keyAt < spaces.calls.indexOf('DeleteBucket sp2'))
      assert(!spaces.buckets.has('sp2'))
      const gone = row('sp2')
      assert.equal(gone.state, 'deleted')
      assert.equal(gone.delete_reason, 'deleted')
      assert.equal(gone.deleted_at, clock)
      assert(audit().includes('testStorage.delete sp2'))
      assert(audit().includes('testStorage.deleted sp2 deleted'))
      // Deleted: 404 to a delete, listed only with deleted.
      assert.throws(() => storage.delete(mona, 'sp2'), NotFound)
      assert.deepEqual(names(mona), ['sp1'])
      assert.deepEqual(names(mona, true), ['sp2', 'sp1'])
      assert.equal(storage.get(mona, 'sp2').deleteReason, 'deleted')
      // Older than 30 days, a deleted row leaves the listing.
      clock += 31 * 24 * 3_600_000
      assert.deepEqual(names(mona, true), ['sp1'])
      // A name not in the table is 404, and its bucket is left alone.
      spaces.buckets.set('not-ours', new Map())
      assert.throws(() => storage.delete(boss, 'not-ours'), NotFound)
      assert(spaces.buckets.has('not-ours'))
    })

    it('TS14 key names do not cross: tearing down foo leaves foo-setup’s key and another master’s foo keys', async () => {
      const foo = await create(mona, { name: 'foo' })
      const fooSetup = await create(mona, { name: 'foo-setup' })
      await create(mona, { name: 'usage-e2e' })
      assert.deepEqual(keyNames(), [
        'mason-ts-m1-foo',
        'mason-ts-m1-foo-setup',
        'mason-ts-m1-usage-e2e',
      ])
      assert(cloud.spacesCalls.includes('create mason-tss-m1-foo-setup-setup'))
      assert(foo.accessKeyId !== fooSetup.accessKeyId)
      // Another master on the same DigitalOcean account, its account id the same, with its own Space foo's keys.
      for (const name of ['mason-ts-m2-foo', 'mason-tss-m2-foo-setup'])
        await cloud.createSpacesKey(name, [
          { bucket: '', permission: 'fullaccess' },
        ])
      spaces.calls.length = 0
      storage.delete(mona, 'foo')
      await storage.idle()
      assert.deepEqual(
        spaces.calls.filter((call) => call.startsWith('DeleteKey')),
        ['DeleteKey mason-ts-m1-foo', 'DeleteKey mason-tss-m1-foo-setup'],
      )
      assert(keyNames().includes('mason-ts-m1-foo-setup'))
      assert(keyNames().includes('mason-ts-m2-foo'))
      assert(keyNames().includes('mason-tss-m2-foo-setup'))
      await client(fooSetup).put('foo-setup', 'still', Buffer.from('ok'))
    })

    it('TS15 a teardown finds keys the row never recorded', async () => {
      await create(mona, { name: 'stray' })
      database.db
        .prepare("UPDATE test_storage SET key_id=NULL WHERE name='stray'")
        .run()
      await cloud.createSpacesKey('mason-tss-m1-stray-setup', [
        { bucket: '', permission: 'fullaccess' },
      ])
      storage.delete(mona, 'stray')
      await storage.idle()
      assert.deepEqual(keyNames(), [])
      assert.equal(row('stray').state, 'deleted')
    })

    it('TS16 a failed teardown stays deleting with its error and retries a minute later, then on a delete again', async () => {
      await create(mona, { name: 'sticky' })
      spaces.failNext.set('DeleteBucket', 1)
      storage.delete(mona, 'sticky')
      await storage.idle()
      const failed = row('sticky')
      assert.equal(failed.state, 'deleting')
      assert.match(failed.error!, /Deleting Space sticky/)
      assert.equal(failed.attempts, 1)
      assert.equal(failed.next_attempt_at, clock + 60_000)
      assert.equal(storage.get(mona, 'sticky').error, failed.error)
      // The next failures wait 2, 4 … minutes, up to an hour.
      const delays: number[] = []
      for (let attempt = 0; attempt < 7; attempt++) {
        spaces.failNext.set('DeleteBucket', 1)
        await storage.teardown(row('sticky'), 'deleted', mona)
        delays.push((row('sticky').next_attempt_at! - clock) / 60_000)
      }
      assert.deepEqual(delays, [2, 4, 8, 16, 32, 60, 60])
      // A delete of a deleting row makes it due and tears it down.
      const again = storage.delete(mona, 'sticky')
      assert.equal(again.state, 'deleting')
      await storage.idle()
      assert.equal(row('sticky').state, 'deleted')
      assert.equal(row('sticky').error, null)
      assert.equal(row('sticky').delete_reason, 'deleted')
    })

    it('TS16b a write the teardown cannot make is logged; it never rejects, and idle still ends', async () => {
      await create(mona, { name: 'unwritten' })
      const audit = database.audit.bind(database)
      database.audit = (actor, action, target): void => {
        if (action === 'testStorage.deleted') throw new Error('disk full')
        audit(actor, action, target)
      }
      const unhandled: unknown[] = []
      const listener = (reason: unknown): void => {
        unhandled.push(reason)
      }
      process.on('unhandledRejection', listener)
      try {
        logs.length = 0
        storage.delete(mona, 'unwritten')
        await storage.idle()
        await new Promise((resolve) => setImmediate(resolve))
      } finally {
        process.off('unhandledRejection', listener)
        database.audit = audit
      }
      assert.deepEqual(unhandled, [])
      assert.deepEqual(logs, [
        "Test Space unwritten's teardown could not be recorded: disk full",
      ])
      // The closing write rolled back: still deleting, for the next pass.
      assert.equal(row('unwritten').state, 'deleting')
      assert(!spaces.buckets.has('unwritten'))
      await storage.pass()
      assert.equal(row('unwritten').state, 'deleted')
    })

    it('TS17 one teardown per name runs at a time, and a missing key and bucket count as done', async () => {
      await create(mona, { name: 'once' })
      const first = storage.teardown(row('once'), 'missing', mona)
      assert.equal(storage.teardown(row('once'), 'missing', mona), first)
      await first
      assert.equal(row('once').state, 'deleted')
      assert.equal(row('once').delete_reason, 'missing')
      // Gone already: done again, without an error.
      database.db
        .prepare(
          "UPDATE test_storage SET state='ready',delete_reason=NULL WHERE name='once'",
        )
        .run()
      await storage.teardown(row('once'), 'missing', mona)
      assert.equal(row('once').state, 'deleted')
      // A row whose account is gone cannot be torn down.
      await create(mona, { name: 'orphaned' })
      accounts = []
      await storage.teardown(row('orphaned'), 'deleted', mona)
      assert.match(row('orphaned').error!, /Account e2e cannot reach/)
    })

    it('U2.8 a create and a delete write one system line per committed audit row, in order, naming no key id or secret', async () => {
      const created = await create(mona, { name: 'evented' })
      storage.delete(mona, 'evented')
      await storage.idle()
      await settle()
      assert.deepEqual(lines, [
        `testStorage.create evented by ${mona.label}`,
        `testStorage.made evented by ${mona.label}`,
        `testStorage.key evented by ${mona.label}`,
        `testStorage.ready evented by ${mona.label}`,
        `testStorage.delete evented by ${mona.label}`,
        `testStorage.deleted evented deleted by ${mona.label}`,
      ])
      assert.deepEqual(
        lines,
        audit().map((entry) => `${entry} by ${mona.label}`),
      )
      const text = lines.join('\n')
      assert(!text.includes(created.accessKeyId))
      assert(!text.includes(created.secretAccessKey))
    })

    it('U2.8 a failed create writes the lines of the rows it committed, and none of a rolled-back one', async () => {
      // The made row commits; the key fails, so the create rolls back.
      cloud.createSpacesKey = async (): Promise<never> => {
        throw new ProviderError(
          'DigitalOcean POST /spaces/keys: 500 down',
          'unavailable',
        )
      }
      await assert.rejects(create(mona, { name: 'unkeyed' }))
      await settle()
      assert.deepEqual(
        lines,
        audit().map((entry) => `${entry} by ${mona.label}`),
      )
      assert.equal(lines[0], `testStorage.create unkeyed by ${mona.label}`)
      assert.equal(
        lines.at(-1),
        `testStorage.deleted unkeyed failedCreate by ${mona.label}`,
      )
    })
  })

  describe('settings and cloud accounts', () => {
    it('TS19 the testStorage area reads its defaults and checks each field', async () => {
      const settings = new Settings(database)
      settings.register(
        'testStorage',
        testStorageArea(() => accounts),
      )
      assert.deepEqual(settings.get(mona, 'testStorage'), {
        defaultTtlHours: 168,
        maxTtlHours: 720,
        maxSpaces: 50,
      })
      for (const reader of [devon, person('Tess', 'tester')])
        assert.throws(() => settings.get(reader, 'testStorage'), Forbidden)
      await assert.rejects(settings.set(devon, 'testStorage', {}), Forbidden)
      const refusals: Array<[unknown, string]> = [
        [
          { defaultTtlHours: 0 },
          'defaultTtlHours is a whole number of hours from 1 to 720',
        ],
        [
          { maxTtlHours: 721 },
          'maxTtlHours is a whole number of hours from 1 to 720',
        ],
        [
          { defaultTtlHours: 100, maxTtlHours: 50 },
          'maxTtlHours must be at least defaultTtlHours',
        ],
        [{ maxSpaces: 91 }, 'maxSpaces is a whole number from 1 to 90'],
        [{ maxSpaces: 2.5 }, 'maxSpaces is a whole number from 1 to 90'],
        [{ other: 1 }, 'testStorage has no field other'],
        [[], 'testStorage is an object'],
        [{ account: 7 }, 'account 7 is not a DigitalOcean cloud account'],
      ]
      for (const [value, message] of refusals)
        await assert.rejects(settings.set(mona, 'testStorage', value), {
          message,
        })
      assert.deepEqual(
        await settings.set(mona, 'testStorage', {
          account: 'e2e',
          maxSpaces: 3,
        }),
        {
          defaultTtlHours: 168,
          maxTtlHours: 720,
          maxSpaces: 3,
          account: 'e2e',
        },
      )
    })

    it('TS20 an account holding live test Spaces cannot be removed; once they are deleted it can', async () => {
      const settings = new Settings(database)
      settings.register(
        'cloudAccounts',
        cloudAccountsArea((id) => storage.usedBy(id)),
      )
      await settings.set(localOperator, 'cloudAccounts', {
        accounts: [
          { id: 'e2e', name: 'E2E', provider: 'digitalocean', key: DO_KEY },
        ],
      })
      await create(mona, { name: 'pinned' })
      await assert.rejects(
        settings.set(localOperator, 'cloudAccounts', { accounts: [] }),
        {
          message:
            'Account e2e is used by test storage (1 Spaces); change or remove it first',
        },
      )
      // Its key may change.
      await settings.set(localOperator, 'cloudAccounts', {
        accounts: [
          {
            id: 'e2e',
            name: 'E2E',
            provider: 'digitalocean',
            key: 'dop_v1_' + 'f'.repeat(64),
          },
        ],
      })
      storage.delete(mona, 'pinned')
      await storage.idle()
      await settings.set(localOperator, 'cloudAccounts', { accounts: [] })
    })
  })

  describe('the reaper', () => {
    const MINUTE = 60_000
    const HOUR = 60 * MINUTE
    let release: () => void
    const held = (
      when?: (url: string, init?: RequestInit) => boolean,
    ): void => {
      if (when != null) holdWhen = when
      holding = false
      hold = new Promise((resolve) => {
        release = (): void => {
          hold = undefined
          resolve()
        }
      })
    }
    const until = async (check: () => boolean): Promise<void> => {
      for (let tries = 0; !check(); tries++) {
        if (tries > 1000) throw new Error('timed out')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    const set = (
      name: string,
      fields: Record<string, number | string | null>,
    ): void => {
      const columns = Object.keys(fields)
      database.db
        .prepare(
          `UPDATE test_storage SET ${columns.map((column) => `${column}=?`).join(',')} WHERE name=?`,
        )
        .run(...Object.values(fields), name)
    }
    const reaps = (): Array<{ actor: unknown; target: string; via: string }> =>
      database.db
        .prepare(
          "SELECT actor,target,via FROM audit WHERE action='testStorage.reap' ORDER BY id",
        )
        .all()
        .map(
          (entry) =>
            ({ ...entry }) as { actor: unknown; target: string; via: string },
        )
    const putBytes = async (
      created: TestSpaceCreated,
      sizes: number[],
    ): Promise<void> => {
      for (const [index, size] of sizes.entries())
        await client(created).put(
          created.name,
          `o${size}-${index}`,
          Buffer.alloc(size, 1),
        )
    }
    const setupKeys = (prefix: string): string[] =>
      cloud.spacesCalls.filter((call) => call.startsWith(prefix))

    it('TS21 (U2.8) tears down a Space whose TTL has passed, as the reaper, with its reap and deleted lines, and leaves one that has not', async () => {
      await create(mona, { name: 'old', ttlHours: 1 })
      await create(mona, { name: 'young', ttlHours: 1 })
      set('old', { expires_at: clock - 1 })
      set('young', { expires_at: clock + 1 })
      await settle()
      lines.length = 0
      await storage.pass()
      assert.equal(row('old').state, 'deleted')
      assert.equal(row('old').delete_reason, 'expired')
      assert.equal(row('old').deleted_at, clock)
      assert.equal(row('young').state, 'ready')
      assert(!spaces.buckets.has('old'))
      assert.deepEqual(keyNames(), ['mason-ts-m1-young'])
      assert.deepEqual(reaps(), [
        { actor: null, target: 'old expired', via: 'reaper' },
      ])
      assert.deepEqual(audit().slice(-2), [
        'testStorage.reap old expired',
        'testStorage.deleted old expired',
      ])
      await settle()
      assert.deepEqual(lines, [
        'testStorage.reap old expired by reaper',
        'testStorage.deleted old expired by reaper',
      ])
      // A minute on, the young one goes too.
      clock += 1
      await storage.pass()
      assert.equal(row('young').delete_reason, 'expired')
    })

    it('TS22 tears down the Spaces whose owner is gone, and leaves live owners’ and a creatorless key’s', async () => {
      const people = new People(database)
      const gone: string[] = []
      // An account removed, and one disabled.
      const ann = person('Ann', 'manager')
      await create(ann, { name: 'ann-removed' })
      const dee = person('Dee', 'manager')
      await create(dee, { name: 'dee-disabled' })
      // Keys revoked, expired and deleted.
      const revoked = keyOf(mona, { role: 'manager', name: 'revoked' })
      await create(revoked, { name: 'key-revoked' })
      const expiring = keyOf(mona, {
        role: 'manager',
        name: 'expiring',
        expiresAt: clock + 10_000,
      })
      await create(expiring, { name: 'key-expired' })
      const dropped = keyOf(mona, { role: 'manager', name: 'dropped' })
      await create(dropped, { name: 'key-deleted' })
      // The keys of a person removed, a person disabled, and a person whose row is gone.
      const rae = person('Rae', 'manager')
      const raeKey = keyOf(rae, { role: 'manager', name: 'rae-ci' })
      await create(raeKey, { name: 'key-of-removed' })
      const kit = person('Kit', 'manager')
      const kitKey = keyOf(kit, { role: 'manager', name: 'kit-ci' })
      await create(kitKey, { name: 'key-of-disabled' })
      const zed = person('Zed', 'manager')
      const zedKey = keyOf(zed, { role: 'manager', name: 'zed-ci' })
      await create(zedKey, { name: 'key-of-missing' })
      gone.push(
        'ann-removed',
        'dee-disabled',
        'key-revoked',
        'key-expired',
        'key-deleted',
        'key-of-removed',
        'key-of-disabled',
        'key-of-missing',
      )
      // Live: a person, a key with a live creator, and a key with no creator.
      await create(mona, { name: 'live-account' })
      const live = keyOf(mona, { role: 'manager', name: 'live' })
      await create(live, { name: 'live-key' })
      const operatorKey = keyOf(localOperator, {
        role: 'manager',
        name: 'no-creator',
      })
      await create(operatorKey, { name: 'live-creatorless' })

      people.remove(boss, ann.accountId!)
      await people.update(boss, dee.accountId!, { disabled: true })
      keys.revoke(mona, revoked.keyId!)
      clock += 20_000
      database.db.prepare('DELETE FROM api_keys WHERE id=?').run(dropped.keyId!)
      people.remove(boss, rae.accountId!)
      await people.update(boss, kit.accountId!, { disabled: true })
      // Disabling a person leaves their keys unrevoked.
      assert.equal(
        database.db
          .prepare('SELECT revoked FROM api_keys WHERE id=?')
          .get(kitKey.keyId!)!.revoked,
        0,
      )
      database.db.exec('PRAGMA foreign_keys=OFF')
      database.db.prepare('DELETE FROM accounts WHERE id=?').run(zed.accountId!)
      database.db.exec('PRAGMA foreign_keys=ON')

      await storage.pass()
      for (const name of gone) {
        assert.equal(row(name).state, 'deleted', name)
        assert.equal(row(name).delete_reason, 'ownerGone', name)
        assert(!spaces.buckets.has(name), name)
      }
      for (const name of ['live-account', 'live-key', 'live-creatorless'])
        assert.equal(row(name).state, 'ready', name)
      assert.deepEqual(
        reaps().map((entry) => entry.target),
        gone.map((name) => `${name} ownerGone`).sort(),
      )
      assert.deepEqual(keyNames(), [
        'mason-ts-m1-live-account',
        'mason-ts-m1-live-creatorless',
        'mason-ts-m1-live-key',
      ])
    })

    it('TS23 tears down a create a stopped master abandoned after 15 minutes, never a running one, and never a bucket its create did not make', async () => {
      const insert = (name: string, age: number): void => {
        database.db
          .prepare(
            "INSERT INTO test_storage(name,account,region,endpoint,owner,owner_label,state,created_at,expires_at) VALUES(?,'e2e','sfo3','https://sfo3.digitaloceanspaces.com',?,'Mona','creating',?,?)",
          )
          .run(name, mona.label, clock - age, clock + HOUR)
      }
      held()
      const running = create(mona, { name: 'running' })
      await until(() => holding)
      clock += 16 * MINUTE
      insert('stale', 16 * MINUTE)
      insert('fresh', 14 * MINUTE)
      // Its create had found the name free and sent the PUT.
      set('stale', { made: 1 })
      spaces.buckets.set('stale', new Map([['left', Buffer.from('x')]]))
      // Its create stopped before it found the name free: the bucket of that
      // name (the host's builds Space, say) is not Mason's.
      insert('host-builds', 16 * MINUTE)
      spaces.buckets.set(
        'host-builds',
        new Map([['build.ipa', Buffer.from('ipa')]]),
      )
      await storage.pass()
      assert.equal(row('stale').state, 'deleted')
      assert.equal(row('stale').delete_reason, 'abandoned')
      assert(!spaces.buckets.has('stale'))
      assert.equal(row('host-builds').state, 'deleted')
      assert.equal(row('host-builds').delete_reason, 'abandoned')
      assert.equal(
        spaces.buckets.get('host-builds')!.get('build.ipa')!.toString(),
        'ipa',
      )
      assert(!spaces.calls.includes('DeleteBucket host-builds'))
      assert.equal(row('fresh').state, 'creating')
      assert.equal(row('running').state, 'creating')
      release()
      await running
      assert.equal(row('running').state, 'ready')
      assert.deepEqual(
        reaps().map((entry) => entry.target),
        ['host-builds abandoned', 'stale abandoned'],
      )
      // The owner's delete of such a row leaves the bucket too.
      insert('owner-builds', 0)
      spaces.buckets.set('owner-builds', new Map([['a', Buffer.from('a')]]))
      storage.delete(mona, 'owner-builds')
      await storage.idle()
      assert.equal(row('owner-builds').state, 'deleted')
      assert(spaces.buckets.get('owner-builds')!.has('a'))
    })

    it('TS24 an abandoned create’s keys are found by name when the row never recorded them', async () => {
      await create(mona, { name: 'halted' })
      set('halted', {
        state: 'creating',
        key_id: null,
        created_at: clock - 16 * MINUTE,
      })
      await cloud.createSpacesKey('mason-tss-m1-halted-setup', [
        { bucket: '', permission: 'fullaccess' },
      ])
      assert.deepEqual(keyNames(), [
        'mason-ts-m1-halted',
        'mason-tss-m1-halted-setup',
      ])
      await storage.pass()
      assert.deepEqual(keyNames(), [])
      assert(!spaces.buckets.has('halted'))
      assert.equal(row('halted').state, 'deleted')
      assert.equal(row('halted').delete_reason, 'abandoned')
    })

    it('TS25 retries a failed teardown when due, backing off to an hour, and names it in the notices from the 10th failure', async () => {
      await create(mona, { name: 'sticky' })
      spaces.failNext.set('DeleteBucket', 1)
      storage.delete(mona, 'sticky')
      await storage.idle()
      assert.equal(row('sticky').attempts, 1)
      // Not due yet: skipped.
      clock += 59_000
      await storage.pass()
      assert.equal(row('sticky').state, 'deleting')
      assert.equal(row('sticky').attempts, 1)
      const delays: number[] = []
      while (row('sticky').attempts < 10) {
        assert.deepEqual(storage.notices(), [])
        clock = row('sticky').next_attempt_at!
        spaces.failNext.set('DeleteBucket', 1)
        await storage.pass()
        delays.push((row('sticky').next_attempt_at! - clock) / MINUTE)
      }
      assert.deepEqual(delays, [2, 4, 8, 16, 32, 60, 60, 60, 60])
      assert.deepEqual(storage.notices(), [
        `Test Space sticky could not be deleted: ${row('sticky').error!}`,
      ])
      assert.match(storage.notices()[0]!, /DeleteBucket|Deleting Space sticky/)
      // A success clears it.
      clock = row('sticky').next_attempt_at!
      await storage.pass()
      assert.equal(row('sticky').state, 'deleted')
      assert.equal(row('sticky').delete_reason, 'deleted')
      assert.deepEqual(storage.notices(), [])
      // A failed create rollback, or a master stopped mid-teardown, leaves
      // next_attempt_at NULL: due at once.
      await create(mona, { name: 'null-due' })
      set('null-due', {
        state: 'deleting',
        delete_reason: 'failedCreate',
        next_attempt_at: null,
        attempts: 0,
      })
      await storage.pass()
      assert.equal(row('null-due').state, 'deleted')
      assert.equal(row('null-due').delete_reason, 'failedCreate')
      // A retry is no new reap.
      assert.deepEqual(reaps(), [])
    })

    it('TS26 passes never overlap, and a delete of a Space the pass is tearing down starts no second teardown', async () => {
      await create(mona, { name: 'overlap' })
      set('overlap', { expires_at: clock })
      held((url, init) => init?.method === 'DELETE' && url.endsWith('/overlap'))
      spaces.calls.length = 0
      const first = storage.pass()
      assert.equal(storage.pass(), first)
      await until(() => holding)
      assert.equal(row('overlap').state, 'deleting')
      assert.equal(storage.delete(mona, 'overlap').state, 'deleting')
      assert.equal(storage.pass(), first)
      release()
      await first
      assert.equal(row('overlap').state, 'deleted')
      assert.equal(row('overlap').delete_reason, 'expired')
      assert.deepEqual(spaces.calls, [
        'DeleteKey mason-tsu-m1-e2e-setup',
        'DeleteKey mason-ts-m1-overlap',
        'DeleteBucket overlap',
        'DeleteKey mason-tss-m1-overlap-setup',
      ])
      assert.notEqual(storage.pass(), first)
    })

    it('TS27 start runs a pass at once and on a timer; stop waits for it and leaves no timer; a failed pass logs one line', async () => {
      await create(mona, { name: 'at-start' })
      set('at-start', { expires_at: clock })
      held(
        (url, init) => init?.method === 'DELETE' && url.endsWith('/at-start'),
      )
      storage = make(undefined, 20)
      storage.start()
      await until(() => holding)
      let stopped = false
      const stopping = storage.stop().then(() => {
        stopped = true
      })
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(stopped, false)
      release()
      await stopping
      assert.equal(row('at-start').state, 'deleted')
      assert.equal((storage as unknown as { timer?: unknown }).timer, undefined)
      // On the timer (a new master, as a stopped one stays stopped): a Space
      // that expires after the first pass is reaped without a call.
      storage = make(undefined, 20)
      storage.start()
      await storage.pass()
      await create(mona, { name: 'on-timer' })
      set('on-timer', { expires_at: clock })
      await until(() => row('on-timer').state === 'deleted')
      await storage.stop()
      // A pass that fails logs one line; the next create still works.
      storage = make()
      database.db.exec('ALTER TABLE test_storage RENAME TO test_storage_away')
      logs.length = 0
      await storage.pass()
      database.db.exec('ALTER TABLE test_storage_away RENAME TO test_storage')
      assert.equal(logs.length, 1)
      assert.match(logs[0]!, /^Test storage pass failed: no such table/)
      await create(mona, { name: 'after-failure' })
      assert.equal(row('after-failure').state, 'ready')
    })

    it('TS27b stop waits for a running create and refuses a new one, and stops a teardown between pages for the next pass', async () => {
      held()
      const running = create(mona, { name: 'mid-create' })
      await until(() => holding)
      let stopped = false
      const stopping = storage.stop().then(() => {
        stopped = true
      })
      await assert.rejects(create(mona, { name: 'too-late' }), {
        message: 'The master is stopping; make the Space once it is back',
      })
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(stopped, false)
      release()
      assert.equal((await running).name, 'mid-create')
      await stopping
      assert.equal(row('mid-create').state, 'ready')
      // Stopped stays stopped: the rest of the master's shutdown, and the web
      // listener that closes after it, still get the refusal, and a delete
      // leaves its row due for the next master's first pass.
      await assert.rejects(create(mona, { name: 'after-stop' }), {
        message: 'The master is stopping; make the Space once it is back',
      })
      assert.equal(row('after-stop').state, undefined)
      const calls = spaces.calls.length
      assert.equal(storage.delete(mona, 'mid-create').state, 'deleting')
      await storage.idle()
      assert.equal(spaces.calls.length, calls)
      assert.equal(row('mid-create').state, 'deleting')
      assert.equal(row('mid-create').next_attempt_at, null)
      storage = make()
      await storage.pass()
      assert.equal(row('mid-create').state, 'deleted')
      assert.equal(row('mid-create').delete_reason, 'deleted')
      // A Space of five objects, two a page: stopped after its first page.
      const big = await create(mona, { name: 'big' })
      await putBytes(big, [1, 2, 3, 4, 5])
      spaces.pageSize = 2
      held(
        (url, init) => init?.method === 'POST' && url.includes('/big?delete'),
      )
      storage.delete(mona, 'big')
      await until(() => holding)
      const halted = storage.stop()
      release()
      await halted
      storage = make()
      assert.equal(spaces.buckets.get('big')!.size, 3)
      assert.equal(row('big').state, 'deleting')
      assert.equal(row('big').attempts, 0)
      assert.equal(row('big').error, null)
      assert(
        logs.includes(
          'Test Space big was not emptied before the master stopped; the next pass goes on',
        ),
      )
      await storage.pass()
      assert.equal(row('big').state, 'deleted')
      assert(!spaces.buckets.has('big'))
      spaces.pageSize = 1000
    })

    it('TS28 measures every ready Space hourly with one setup key per account, and keeps the old figures when a measurement fails', async () => {
      const one = await create(mona, { name: 'measured' })
      await create(mona, { name: 'zero' })
      await putBytes(one, [1, 10, 100])
      // A usage key a stopped master left.
      const leftover = await cloud.createSpacesKey('mason-tsu-m1-e2e-setup', [
        { bucket: '', permission: 'fullaccess' },
      ])
      cloud.spacesCalls.length = 0
      await storage.pass()
      assert.equal(row('measured').bytes, 111)
      assert.equal(row('measured').measured_at, clock)
      assert.equal(row('zero').bytes, 0)
      assert.equal(row('zero').measured_at, clock)
      assert.deepEqual(cloud.spacesCalls, [
        'delete mason-tsu-m1-e2e-setup',
        'create mason-tsu-m1-e2e-setup',
        'delete mason-tsu-m1-e2e-setup',
      ])
      assert(!spaces.keys.has(leftover.id))
      assert.deepEqual(keyNames(), ['mason-ts-m1-measured', 'mason-ts-m1-zero'])
      // Within the hour, nothing is measured.
      const measuredAt = clock
      clock += 30 * MINUTE
      await putBytes(one, [1000])
      await storage.pass()
      assert.equal(row('measured').bytes, 111)
      assert.equal(setupKeys('create mason-tsu-').length, 1)
      // An hour on, it is.
      clock = measuredAt + HOUR
      await storage.pass()
      assert.equal(row('measured').bytes, 1111)
      assert.equal(row('measured').measured_at, clock)
      assert.equal(setupKeys('create mason-tsu-').length, 2)
      // A failed measurement keeps the old figures and logs one line.
      clock += HOUR
      spaces.failNext.set('ListObjectsV2', 1)
      await putBytes(one, [5])
      logs.length = 0
      await storage.pass()
      assert.equal(row('measured').bytes, 1111)
      assert.equal(row('measured').measured_at, clock - HOUR)
      assert.equal(row('measured').state, 'ready')
      assert.equal(row('zero').measured_at, clock)
      assert.equal(logs.length, 1)
      assert.match(logs[0]!, /^Test Space measured could not be measured: /)
      // An account that cannot be reached logs one line too.
      clock += HOUR
      accounts = []
      logs.length = 0
      await storage.pass()
      assert.deepEqual(logs, [
        'Test storage in account e2e could not be measured: Account e2e cannot reach its Spaces',
      ])
    })

    it('TS28b a stop ends the usage pass after the Space it is measuring', async () => {
      const first = await create(mona, { name: 'first-m' })
      await create(mona, { name: 'second-m' })
      await putBytes(first, [3])
      held((url) => url.includes('/first-m?list-type=2'))
      const passing = storage.pass()
      await until(() => holding)
      const stopping = storage.stop()
      release()
      await stopping
      await passing
      assert.equal(row('first-m').bytes, 3)
      assert.equal(row('first-m').measured_at, clock)
      assert.equal(row('second-m').measured_at, null)
      // The usage key was still deleted.
      assert.deepEqual(keyNames(), [
        'mason-ts-m1-first-m',
        'mason-ts-m1-second-m',
      ])
    })

    it('TS29 a new usage key’s refusals are waited out, and a Space that is gone is torn down as missing', async () => {
      const kept = await create(mona, { name: 'waited' })
      await putBytes(kept, [7])
      await create(mona, { name: 'vanished' })
      spaces.buckets.delete('vanished')
      const original = cloud.createSpacesKey.bind(cloud)
      cloud.createSpacesKey = async (
        name,
        grants,
      ): Promise<{ id: string; secret: string }> => {
        spaces.newKeyRefusals = name.startsWith('mason-tsu-') ? 2 : 0
        try {
          return await original(name, grants)
        } finally {
          spaces.newKeyRefusals = 0
        }
      }
      waits = 0
      await storage.pass()
      assert.equal(waits, 2)
      assert.equal(row('waited').bytes, 7)
      assert.equal(row('waited').measured_at, clock)
      assert.equal(row('waited').state, 'ready')
      assert.equal(row('vanished').state, 'deleted')
      assert.equal(row('vanished').delete_reason, 'missing')
      assert(audit().includes('testStorage.reap vanished missing'))
      assert(audit().includes('testStorage.deleted vanished missing'))
      assert.deepEqual(keyNames(), ['mason-ts-m1-waited'])
    })

    it('TS30 the usage pass leaves a running create’s setup key, other Spaces’ keys and another master’s usage key alone', async () => {
      await create(mona, { name: 'usage-e2e' })
      held(
        (url, init) => init?.method === 'HEAD' && url.endsWith('/usage-e2e-x'),
      )
      const creating = create(mona, { name: 'usage-e2e-x' })
      await until(() => holding)
      assert(keyNames().includes('mason-tss-m1-usage-e2e-x-setup'))
      // Another master's usage key on the same account, its account id the same.
      await cloud.createSpacesKey('mason-tsu-m2-e2e-setup', [
        { bucket: '', permission: 'fullaccess' },
      ])
      cloud.spacesCalls.length = 0
      await storage.pass()
      assert.deepEqual(
        cloud.spacesCalls.filter((call) => call.startsWith('delete')),
        ['delete mason-tsu-m1-e2e-setup'],
      )
      assert.deepEqual(keyNames(), [
        'mason-ts-m1-usage-e2e',
        'mason-tss-m1-usage-e2e-x-setup',
        'mason-tsu-m2-e2e-setup',
      ])
      release()
      assert.equal((await creating).name, 'usage-e2e-x')
      assert.equal(row('usage-e2e-x').state, 'ready')
    })

    it('TS30b a CORS change that starts while the usage pass lists the keys keeps its setup key', async () => {
      await create(mona, { name: 'race-cors' })
      let listed = false
      let unlist = (): void => undefined
      const gate = new Promise<void>((resolve) => (unlist = resolve))
      const list = cloud.spacesKeys.bind(cloud)
      cloud.spacesKeys = async (): Promise<
        Array<{ id: string; name: string }>
      > => {
        listed = true
        await gate
        return await list()
      }
      try {
        const passing = storage.pass()
        await until(() => listed)
        held(
          (url, init) =>
            init?.method === 'PUT' && url.endsWith('/race-cors?cors'),
        )
        const changing = storage.setCors(mona, 'race-cors', {
          origins: ['*'],
          methods: ['GET'],
        })
        await until(() => holding)
        assert(keyNames().includes('mason-tss-m1-race-cors-setup'))
        cloud.spacesCalls.length = 0
        unlist()
        await passing
        assert.deepEqual(
          cloud.spacesCalls.filter((call) => call.startsWith('delete')),
          ['delete mason-tsu-m1-e2e-setup'],
        )
        assert(keyNames().includes('mason-tss-m1-race-cors-setup'))
        release()
        assert.deepEqual((await changing).cors?.origins, ['*'])
        assert(!keyNames().includes('mason-tss-m1-race-cors-setup'))
      } finally {
        unlist()
        release()
        cloud.spacesKeys = list
      }
    })

    it('TS31 measures a Space in each of two regions at its own region, with one setup key', async () => {
      const nyc3 = new FakeSpaces('nyc3', spaces.keys)
      await nyc3.start()
      try {
        cloud.otherSpaces = [nyc3]
        const route = FakeSpaces.route([spaces, nyc3])
        const listings: string[] = []
        storage = make({
          endpoint: route.endpoint,
          fetch: (async (url: string | URL, init?: RequestInit) => {
            const href = String(url)
            if (/[?&]list-type=2/.test(href))
              listings.push(
                `${href.startsWith(`${nyc3.endpoint}/`) ? 'nyc3' : 'sfo3'} ${new URL(href).pathname}`,
              )
            return await route.fetch(url, init)
          }) as typeof fetch,
          regions: ['sfo3', 'nyc3'],
        })
        const west = await create(mona, { name: 'west', region: 'sfo3' })
        const east = await create(mona, { name: 'east', region: 'nyc3' })
        await putBytes(west, [111])
        await new SpaceClient(
          { endpoint: nyc3.endpoint, region: 'nyc3' },
          {
            accessKeyId: east.accessKeyId,
            secretAccessKey: east.secretAccessKey,
          },
          nyc3.fetch,
        ).put('east', 'o', Buffer.alloc(2048, 1))
        cloud.spacesCalls.length = 0
        listings.length = 0
        await storage.pass()
        assert.deepEqual(cloud.spacesCalls, [
          'create mason-tsu-m1-e2e-setup',
          'delete mason-tsu-m1-e2e-setup',
        ])
        assert.equal(row('west').bytes, 111)
        assert.equal(row('east').bytes, 2048)
        assert.equal(row('west').measured_at, clock)
        assert.equal(row('east').measured_at, clock)
        assert.equal(row('west').state, 'ready')
        assert.equal(row('east').state, 'ready')
        assert.deepEqual(reaps(), [])
        assert(spaces.buckets.has('west') && nyc3.buckets.has('east'))
        assert.deepEqual(keyNames(), ['mason-ts-m1-east', 'mason-ts-m1-west'])
        assert.deepEqual(listings.sort(), ['nyc3 /east', 'sfo3 /west'])
      } finally {
        await storage.stop()
        await nyc3.close()
      }
    })

    it('TS32 measures before it reaps, so an expiring Space’s last size is kept', async () => {
      const last = await create(mona, { name: 'last-size' })
      await putBytes(last, [5])
      set('last-size', { expires_at: clock })
      await storage.pass()
      assert.equal(row('last-size').state, 'deleted')
      assert.equal(row('last-size').delete_reason, 'expired')
      assert.equal(row('last-size').bytes, 5)
    })
  })

  describe('spend and the budget', () => {
    const GIB = 2 ** 30
    const DAY = 24 * 3_600_000
    const insert = (
      name: string,
      bytes: number,
      createdAt: number,
      deletedAt: number | null,
    ): void => {
      database.db
        .prepare(
          "INSERT INTO test_storage(name,account,region,endpoint,owner,owner_label,state,created_at,expires_at,deleted_at,bytes) VALUES(?,'e2e','sfo3','https://sfo3.digitaloceanspaces.com','account:1','Mona',?,?,?,?,?)",
        )
        .run(
          name,
          deletedAt == null ? 'ready' : 'deleted',
          createdAt,
          createdAt + 30 * DAY,
          deletedAt,
          bytes,
        )
    }

    const spent = async (start: number, end: number): Promise<number> =>
      (await storage.spendSource().rows(start, end)).reduce(
        (sum, row) => sum + row.dollars,
        0,
      )

    it('TS33 prices stored bytes at $0.02 per GiB-month for the share of the month each Space was alive, one row per Space charged to its owner', async () => {
      // November 2026 has 30 days.
      const start = Date.UTC(2026, 10, 1)
      const end = Date.UTC(2026, 11, 1)
      insert('half', 10 * GIB, start, start + 15 * DAY)
      assert(Math.abs((await spent(start, end)) - 0.1) < 1e-9)
      // Deleted before the month: nothing.
      insert('before', 100 * GIB, start - 20 * DAY, start - DAY)
      assert(Math.abs((await spent(start, end)) - 0.1) < 1e-9)
      // Made mid-month and still alive: prorated to the month's end, or to now.
      insert('late', 10 * GIB, start + 15 * DAY, null)
      assert(Math.abs((await spent(start, end)) - 0.2) < 1e-9)
      assert(Math.abs((await spent(start, start + 18 * DAY)) - 0.12) < 1e-9)
      // Not measured yet: nothing.
      insert('unmeasured', 0, start, null)
      assert(Math.abs((await spent(start, end)) - 0.2) < 1e-9)
      // Alive all of December: its whole month.
      assert(Math.abs((await spent(end, Date.UTC(2027, 0, 1))) - 0.2) < 1e-9)
      assert.deepEqual(
        (await storage.spendSource().rows(start, end)).map(
          ({ kind, owner, item, account, category }) => ({
            kind,
            owner,
            item,
            account,
            category,
          }),
        ),
        ['half', 'late'].map((item) => ({
          kind: 'testStorage',
          owner: 'account:1',
          item,
          account: 'e2e',
          category: 'testStorage',
        })),
      )
      // U8: its labels, only when they are asked for.
      database.db
        .prepare(`UPDATE test_storage SET labels='["e2e"]' WHERE name='half'`)
        .run()
      const source = storage.spendSource()
      assert.deepEqual(
        (await source.rows(start, end, { callers: true })).map((row) => [
          row.item,
          row.owner,
          row.labels,
          row.project,
        ]),
        [
          ['half', 'account:1', ['e2e'], undefined],
          ['late', 'account:1', [], undefined],
        ],
      )
      assert((await source.rows(start, end)).every((row) => !('labels' in row)))
    })

    it('TS34c a create whose budget read outlasts the master’s stop is refused, writing no row and making no key', async () => {
      let release = (): void => undefined
      budgetHold = new Promise((resolve) => (release = resolve))
      const pending = create(mona, { name: 'stopped-mid-read' })
      await Promise.resolve()
      await storage.stop()
      release()
      await assert.rejects(pending, (error) => {
        assert(error instanceof Conflict)
        assert.equal(
          error.message,
          'The master is stopping; make the Space once it is back',
        )
        return true
      })
      assert.equal(
        database.db
          .prepare(
            "SELECT COUNT(*) n FROM test_storage WHERE name='stopped-mid-read'",
          )
          .get()!.n,
        0,
      )
      assert.deepEqual(keyNames(), [])
    })

    it('TS34b a create is refused, writing no row, while the budget cannot be read', async () => {
      budgetError = new TestStorageUnavailable(
        'The monthly cloud budget cannot be checked: the meter is down',
      )
      await assert.rejects(create(mona, { name: 'unread-budget' }), (error) => {
        assert(error instanceof TestStorageUnavailable)
        return true
      })
      assert.equal(
        database.db
          .prepare(
            "SELECT COUNT(*) n FROM test_storage WHERE name='unread-budget'",
          )
          .get()!.n,
        0,
      )
      assert.deepEqual(keyNames(), [])
    })

    it('TS34 a create is refused, writing no row, while the budget is spent', async () => {
      budget =
        'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget'
      await assert.rejects(create(mona, { name: 'over-budget' }), (error) => {
        assert(error instanceof Conflict)
        assert.equal(
          error.message,
          'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
        )
        return true
      })
      assert.equal(
        database.db
          .prepare(
            "SELECT COUNT(*) n FROM test_storage WHERE name='over-budget'",
          )
          .get()!.n,
        0,
      )
      assert.deepEqual(keyNames(), [])
      budget = undefined
      assert.equal(
        (await create(mona, { name: 'over-budget' })).name,
        'over-budget',
      )
    })
  })

  describe('cors', () => {
    const CORS = {
      origins: ['https://example.com'],
      methods: ['GET', 'PUT'],
    }
    const FILLED = { ...CORS, allowedHeaders: ['*'], maxAgeSeconds: 3000 }
    const until = async (check: () => boolean): Promise<void> => {
      for (let tries = 0; !check(); tries++) {
        if (tries > 500) throw new Error('timed out')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }

    it('U6.1 cors validation: each bad field is 400 naming it; the defaults are filled in', () => {
      const refused = (
        input: unknown,
        message: string,
        field?: string,
      ): void => {
        assert.throws(() => asTestSpaceCors(input, field), { message })
      }
      const origins =
        'cors.origins is 1 to 20 origins, each * or an http(s) origin with no path, as https://example.com'
      const methods =
        'cors.methods is 1 to 5 distinct methods of GET, HEAD, PUT, POST, DELETE'
      refused('text', 'cors is an object')
      refused(['GET'], 'cors is an object')
      refused(null, 'cors is an object')
      refused({ ...CORS, exposeHeaders: [] }, 'cors has no field exposeHeaders')
      for (const bad of [
        undefined,
        [],
        'https://example.com',
        Array.from({ length: 21 }, (_, i) => `https://a${i}.example`),
        ['https://example.com/'],
        ['https://example.com/path'],
        ['https://example.com?q=1'],
        ['ftp://example.com'],
        ['https://user@example.com'],
        ['example.com'],
        [7],
        ['https://' + 'a'.repeat(200) + '.com'],
      ])
        refused({ ...CORS, origins: bad }, origins)
      for (const bad of [
        undefined,
        [],
        ['GET', 'GET'],
        ['PATCH'],
        ['get'],
        ['GET', 'HEAD', 'PUT', 'POST', 'DELETE', 'GET'],
        'GET',
      ])
        refused({ ...CORS, methods: bad }, methods)
      for (const bad of [
        'x-a',
        Array.from({ length: 21 }, (_, i) => `x-${i}`),
        ['bad header'],
        [''],
        [3],
      ])
        refused(
          { ...CORS, allowedHeaders: bad },
          'cors.allowedHeaders is up to 20 request header names, or *',
        )
      for (const bad of [-1, 86_401, 1.5, '30'])
        refused(
          { ...CORS, maxAgeSeconds: bad },
          'cors.maxAgeSeconds is a whole number of seconds from 0 to 86400',
        )
      // The route's body names no prefix.
      refused({ origins: ['x'], methods: ['GET'] }, origins.slice(5), '')
      refused('text', 'The request is an object', '')
      refused({ ...CORS, other: 1 }, 'The request has no field other', '')
      assert.deepEqual(asTestSpaceCors(CORS), FILLED)
      assert.deepEqual(
        asTestSpaceCors({
          origins: ['*', 'http://localhost:3000', 'https://a.example:8443'],
          methods: ['GET', 'HEAD', 'PUT', 'POST', 'DELETE'],
          allowedHeaders: [],
          maxAgeSeconds: 0,
        }),
        {
          origins: ['*', 'http://localhost:3000', 'https://a.example:8443'],
          methods: ['GET', 'HEAD', 'PUT', 'POST', 'DELETE'],
          allowedHeaders: [],
          maxAgeSeconds: 0,
        },
      )
      // A create's request carries it, checked; the route's clears with origins [] alone.
      assert.deepEqual(
        asTestStorageRequest(
          { region: 'sfo3', name: 'a-cors', cors: CORS },
          720,
        ),
        { region: 'sfo3', name: 'a-cors', cors: FILLED, labels: [] },
      )
      assert.throws(
        () =>
          asTestStorageRequest(
            { region: 'sfo3', cors: { origins: [], methods: ['GET'] } },
            720,
          ),
        { message: origins },
      )
      assert.equal(asTestSpaceCorsChange({ origins: [] }), undefined)
      assert.deepEqual(asTestSpaceCorsChange(CORS), FILLED)
      assert.throws(
        () => asTestSpaceCorsChange({ origins: [], methods: ['GET'] }),
        { message: 'Clearing CORS is {"origins": []}, with no other field' },
      )
      assert.throws(() => asTestSpaceCorsChange(undefined), {
        message: 'The request is an object',
      })
    })

    it('U6.2 cors on a create is put with the setup key, stored, and answered', async () => {
      const created = await create(mona, { name: 'with-cors', cors: CORS })
      assert.deepEqual(created.cors, FILLED)
      assert.deepEqual(spaces.corsRule('with-cors'), {
        origins: ['https://example.com'],
        methods: ['GET', 'PUT'],
        headers: ['*'],
        maxAgeSeconds: 3000,
      })
      // Put once, with the create's full-access setup key, before the scoped key exists.
      assert.deepEqual(spaces.corsCalls, [
        'PutBucketCors with-cors mason-tss-m1-with-cors-setup',
      ])
      assert.deepEqual(JSON.parse(row('with-cors').cors!), FILLED)
      assert.deepEqual(storage.get(mona, 'with-cors').cors, FILLED)
      assert.deepEqual(storage.list(mona)[0]!.cors, FILLED)
      // The setup key is gone; only the scoped key is left.
      assert.deepEqual(keyNames(), ['mason-ts-m1-with-cors'])
    })

    it('U6.3 a cors failure at create rolls it back: keys and bucket removed, row deleted failedCreate, 502', async () => {
      // A 500 is retried: four of them are the create's failure.
      spaces.failNext.set('PutBucketCors', 4)
      await assert.rejects(
        create(mona, { name: 'cors-fails', cors: CORS }),
        (error) => {
          assert(error instanceof TestStorageUpstream)
          assert.equal(
            error.message,
            'Test Space cors-fails could not be made: Setting the CORS of Space cors-fails: InternalError',
          )
          return true
        },
      )
      assert.equal(spaces.failNext.get('PutBucketCors'), 0)
      assert(!spaces.buckets.has('cors-fails'))
      assert.deepEqual(keyNames(), [])
      assert.equal(row('cors-fails').state, 'deleted')
      assert.equal(row('cors-fails').delete_reason, 'failedCreate')
      assert.deepEqual(audit(), [
        'testStorage.create cors-fails',
        'testStorage.made cors-fails',
        'testStorage.deleted cors-fails failedCreate',
      ])
    })

    it('U6.6 a create without cors sends no CORS request and answers none', async () => {
      const created = await create(mona, { name: 'no-cors' })
      assert.equal('cors' in created, false)
      assert.deepEqual(spaces.corsCalls, [])
      assert.equal(row('no-cors').cors, null)
      assert.equal('cors' in storage.get(mona, 'no-cors'), false)
    })

    it('U6.4 setCors changes and clears cors with a setup key, audits it, and refuses what is not ready', async () => {
      await create(mona, { name: 'change-cors' })
      const changed = await storage.setCors(mona, 'change-cors', {
        origins: ['*'],
        methods: ['GET'],
        maxAgeSeconds: 60,
      })
      assert.deepEqual(changed.cors, {
        origins: ['*'],
        methods: ['GET'],
        allowedHeaders: ['*'],
        maxAgeSeconds: 60,
      })
      assert.equal(spaces.corsRule('change-cors')?.maxAgeSeconds, 60)
      // An admin may change anyone's; another manager sees a 404.
      await assert.rejects(
        storage.setCors(max, 'change-cors', { origins: [] }),
        NotFound,
      )
      const cleared = await storage.setCors(boss, 'change-cors', {
        origins: [],
      })
      assert.equal('cors' in cleared, false)
      assert.equal(spaces.corsRule('change-cors'), undefined)
      assert.equal(row('change-cors').cors, null)
      assert.deepEqual(spaces.corsCalls, [
        'PutBucketCors change-cors mason-tss-m1-change-cors-setup',
        'DeleteBucketCors change-cors mason-tss-m1-change-cors-setup',
      ])
      assert.deepEqual(keyNames(), ['mason-ts-m1-change-cors'])
      assert.deepEqual(audit().slice(-2), [
        'testStorage.cors change-cors set',
        'testStorage.cors change-cors cleared',
      ])
      // A bad body is 400 before anything is sent.
      await assert.rejects(
        storage.setCors(mona, 'change-cors', { origins: ['*'] }),
        {
          message:
            'methods is 1 to 5 distinct methods of GET, HEAD, PUT, POST, DELETE',
        },
      )
      // A developer is refused; an unknown name is 404.
      await assert.rejects(storage.setCors(devon, 'change-cors', CORS), {
        message: 'Not allowed for the developer role',
      })
      await assert.rejects(storage.setCors(mona, 'nope', CORS), NotFound)
      // Not ready: 409, nothing sent.
      database.db
        .prepare(
          "UPDATE test_storage SET state='deleting' WHERE name='change-cors'",
        )
        .run()
      await assert.rejects(storage.setCors(mona, 'change-cors', CORS), {
        message:
          'Test Space change-cors is deleting; its CORS changes only while it is ready',
      })
      assert.equal(spaces.corsCalls.length, 2)
    })

    it('U6.4 setCors: a Spaces failure is a 502 that leaves the row; an account without keys is 409', async () => {
      await create(mona, { name: 'cors-down', cors: CORS })
      spaces.failNext.set('DeleteBucketCors', 1)
      await assert.rejects(
        storage.setCors(mona, 'cors-down', { origins: [] }),
        (error) => {
          assert(error instanceof TestStorageUpstream)
          assert.equal(
            error.message,
            'The CORS of test Space cors-down could not be changed: Clearing the CORS of Space cors-down: InternalError',
          )
          return true
        },
      )
      assert.deepEqual(JSON.parse(row('cors-down').cors!), FILLED)
      assert.deepEqual(keyNames(), ['mason-ts-m1-cors-down'])
      assert(!audit().some((entry) => entry.startsWith('testStorage.cors')))
      // A setup key delete that fails is tried again, 5 s apart.
      const original = cloud.deleteSpacesKey.bind(cloud)
      let failures = 1
      cloud.deleteSpacesKey = async (id): Promise<void> => {
        if (
          failures-- > 0 &&
          spaces.keys.get(id)?.name.endsWith('-setup') === true
        )
          throw new ProviderError(
            'DigitalOcean DELETE /spaces/keys: 500',
            'unavailable',
          )
        await original(id)
      }
      logs.length = 0
      waits = 0
      await storage.setCors(mona, 'cors-down', CORS)
      assert.deepEqual(keyNames(), ['mason-ts-m1-cors-down'])
      assert.equal(waits, 1)
      assert.equal(logs.length, 0)
      // One that cannot be deleted in three tries is logged; the change stands.
      failures = 3
      try {
        const cleared = await storage.setCors(mona, 'cors-down', {
          origins: [],
        })
        assert.equal(cleared.cors, undefined)
      } finally {
        cloud.deleteSpacesKey = original
      }
      assert(
        logs.some((line) =>
          line.startsWith(
            'Setup key mason-tss-m1-cors-down-setup could not be deleted; the Space',
          ),
        ),
      )
      assert.deepEqual(keyNames(), [
        'mason-ts-m1-cors-down',
        'mason-tss-m1-cors-down-setup',
      ])
      // The reaper's next measure deletes it by name; the Space stays.
      clock += 2 * 3_600_000
      await storage.pass()
      assert.deepEqual(keyNames(), ['mason-ts-m1-cors-down'])
      assert.equal(row('cors-down').state, 'ready')
      // Its account can no longer make keys.
      accounts = []
      await assert.rejects(storage.setCors(mona, 'cors-down', CORS), {
        message: 'Account e2e cannot make Spaces keys',
      })
    })

    it('U6.4 setCors in flight: a second change, a delete and the reaper wait; stop waits for it; a row deleted meanwhile is 409', async () => {
      await create(mona, { name: 'cors-flight' })
      let release!: () => void
      hold = new Promise((resolve) => {
        release = (): void => {
          hold = undefined
          resolve()
        }
      })
      holding = false
      holdWhen = (url, init): boolean =>
        url.endsWith('?cors') && init?.method === 'PUT'
      const changing = storage.setCors(mona, 'cors-flight', CORS)
      await until(() => holding)
      await assert.rejects(storage.setCors(mona, 'cors-flight', CORS), {
        message: "Test Space cors-flight's CORS is already being changed",
      })
      assert.throws(() => storage.delete(mona, 'cors-flight'), {
        message:
          "Test Space cors-flight's CORS is being changed; delete it once that ends",
      })
      // Expired meanwhile: the reaper leaves it to its next pass.
      clock += 400 * 3_600_000
      await storage.pass()
      assert.equal(row('cors-flight').state, 'ready')
      // The row leaves ready another way: the change is 409, the row as it is.
      database.db
        .prepare(
          "UPDATE test_storage SET state='deleting' WHERE name='cors-flight'",
        )
        .run()
      const stopped = storage.stop()
      await assert.rejects(
        storage.setCors(mona, 'cors-flight', CORS),
        /is deleting/,
      )
      release()
      await assert.rejects(changing, {
        message:
          'Test Space cors-flight was deleted while its CORS was being changed',
      })
      await stopped
      assert.equal(row('cors-flight').cors, null)
      database.db
        .prepare(
          "UPDATE test_storage SET state='ready' WHERE name='cors-flight'",
        )
        .run()
      await assert.rejects(storage.setCors(mona, 'cors-flight', CORS), {
        message:
          "The master is stopping; change the Space's CORS once it is back",
      })
    })
  })

  describe('labels', () => {
    it('U9.1 labels: kept and deduplicated; too many, too long, a bad character and mason- are 400 with the machines’ sentences', () => {
      const request = (labels: unknown): string[] =>
        asTestStorageRequest({ region: 'sfo3', labels }, 720).labels
      assert.deepEqual(request(['ci', 'run:42', 'ci', 'A_b-1']), [
        'ci',
        'run:42',
        'A_b-1',
      ])
      assert.deepEqual(asTestStorageRequest({ region: 'sfo3' }, 720).labels, [])
      assert.deepEqual(request(null), [])
      const shape =
        'labels are at most 10, each 1 to 60 letters, digits, colons, hyphens or underscores'
      for (const bad of [
        Array.from({ length: 11 }, (_, index) => `l${index}`),
        ['x'.repeat(61)],
        ['has space'],
        ['dot.ted'],
        [''],
        [7],
        'ci',
      ])
        assert.throws(() => request(bad), { message: shape }, String(bad))
      assert.deepEqual(request(['x'.repeat(60)]), ['x'.repeat(60)])
      assert.throws(() => request(['ok', 'Mason-own']), {
        message:
          'The label Mason-own starts with mason-, which Mason keeps for its own tags',
      })
    })

    it('U9.2 a create stores its labels, and every answer carries them; none is []', async () => {
      const created = await create(mona, {
        name: 'labelled',
        labels: ['ci', 'run:42', 'ci'],
      })
      assert.deepEqual(created.labels, ['ci', 'run:42'])
      assert.equal(row('labelled').labels, '["ci","run:42"]')
      assert.deepEqual(storage.get(mona, 'labelled').labels, ['ci', 'run:42'])
      assert.deepEqual(
        storage.list(mona).find((space) => space.name === 'labelled')!.labels,
        ['ci', 'run:42'],
      )
      const plain = await create(mona, { name: 'unlabelled' })
      assert.deepEqual(plain.labels, [])
      assert.equal(row('unlabelled').labels, '[]')
      assert.deepEqual(storage.get(mona, 'unlabelled').labels, [])
      const deleting = storage.delete(mona, 'labelled')
      assert.equal(deleting.state, 'deleting')
      assert.deepEqual(deleting.labels, ['ci', 'run:42'])
      await storage.idle()
      assert.deepEqual(storage.get(mona, 'labelled').labels, ['ci', 'run:42'])
      // A refused label writes no row.
      await assert.rejects(
        create(mona, { name: 'refused-label', labels: ['mason-x'] }),
        /starts with mason-/,
      )
      assert.equal(
        database.db
          .prepare("SELECT 1 FROM test_storage WHERE name='refused-label'")
          .get(),
        undefined,
      )
    })

    it('U9.3 list with a label keeps the caller’s Spaces carrying it, with deleted too, and every one for an admin', async () => {
      await create(mona, { name: 'lab-a', labels: ['ci', 'a'] })
      await create(mona, { name: 'lab-b', labels: ['ci'] })
      await create(mona, { name: 'lab-c' })
      await create(max, { name: 'lab-d', labels: ['ci'] })
      const names = (actor: Actor, label?: string, deleted = false): string[] =>
        storage
          .list(actor, { deleted, ...(label == null ? {} : { label }) })
          .map((space) => space.name)
      assert.deepEqual(names(mona, 'ci'), ['lab-b', 'lab-a'])
      assert.deepEqual(names(mona, 'a'), ['lab-a'])
      assert.deepEqual(names(mona, 'none'), [])
      assert.deepEqual(names(mona), ['lab-c', 'lab-b', 'lab-a'])
      assert.deepEqual(names(max, 'ci'), ['lab-d'])
      assert.deepEqual(names(boss, 'ci'), ['lab-d', 'lab-b', 'lab-a'])
      storage.delete(mona, 'lab-a')
      await storage.idle()
      assert.deepEqual(names(mona, 'ci'), ['lab-b'])
      assert.deepEqual(names(mona, 'ci', true), ['lab-b', 'lab-a'])
      assert.deepEqual(names(boss, 'a', true), ['lab-a'])
    })
  })
})
