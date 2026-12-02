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
import { Forbidden, localOperator, type Actor, type Role } from './roles.js'
import { Settings } from './settings.js'
import {
  asTestStorageRequest,
  TestStorage,
  testStorageArea,
  TestStorageUpstream,
  type TestStorageEvent,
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
  let events: TestStorageEvent[]
  let waits: number
  let logs: string[]
  /** While set, a check object's write waits for it. */
  let hold: Promise<void> | undefined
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
  ): TestStorage =>
    new TestStorage({
      master: database,
      masterId: 'm1',
      setting: () => setting,
      accounts: () => accounts,
      provider: (id) =>
        accounts.some((entry) => entry.id === id) ? cloud : undefined,
      spaces: {
        endpoint: route.endpoint,
        fetch: (async (url: string | URL, init?: RequestInit) => {
          if (hold != null && /\/mason-check\//.test(String(url))) await hold
          return await route.fetch(url, init)
        }) as typeof fetch,
        wait: async (): Promise<void> => {
          waits++
        },
        regions: route.regions ?? ['sfo3'],
      },
      events: { record: (event) => events.push(event) },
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
    events = []
    waits = 0
    logs = []
    hold = undefined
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
    const failScopedKey = (): void => {
      const original = cloud.createSpacesKey.bind(cloud)
      cloud.createSpacesKey = async (
        name,
        grants,
      ): Promise<{ id: string; secret: string }> => {
        if (name.startsWith('mason-ts-'))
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

    it('TS18 events carry the owner and principal, never a key id or secret', async () => {
      const created = await create(mona, { name: 'evented' })
      storage.delete(mona, 'evented')
      await storage.idle()
      assert(events.every((event) => event.at === clock))
      assert.deepEqual(
        events.map(({ at: _at, ...event }) => event),
        [
          {
            action: 'create',
            name: 'evented',
            region: 'sfo3',
            owner: mona.label,
            principal: mona.label,
          },
          {
            action: 'delete',
            name: 'evented',
            region: 'sfo3',
            owner: mona.label,
            principal: mona.label,
            reason: 'deleted',
          },
        ],
      )
      const text = JSON.stringify(events)
      assert(!text.includes(created.accessKeyId))
      assert(!text.includes(created.secretAccessKey))
      // A recorder that throws is logged; the create still answers.
      storage = new TestStorage({
        master: database,
        masterId: 'm1',
        setting: (): typeof setting => setting,
        accounts: (): CloudAccount[] => accounts,
        provider: (): FakeCloud => cloud,
        spaces: {
          endpoint: (): string => spaces.endpoint,
          fetch: spaces.fetch,
          wait: async (): Promise<void> => undefined,
          regions: ['sfo3'],
        },
        events: {
          record: (): void => {
            throw new Error('records down')
          },
        },
        log: (line): void => {
          logs.push(line)
        },
      })
      await create(mona, { name: 'unrecorded' })
      assert(logs.some((line) => line.includes('records down')))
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
})
