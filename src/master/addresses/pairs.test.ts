import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, it } from 'mocha'
import { FakeCloud } from '../../test/fakeCloud.js'
import {
  insertClaim,
  insertMachine,
  seedAccountA,
  seedAccountB,
} from '../../test/addressRig.js'
import type { CloudAccount } from '../cloud/accounts.js'
import { ProviderError, type CloudProvider } from '../cloud/digitalocean.js'
import { MasterDatabase } from '../database.js'
import { Forbidden, localOperator, type Actor } from '../roles.js'
import { Settings } from '../settings.js'
import { AddressPairs, AddressRefusal } from './pairs.js'
import { addressPairsArea, storedPairs } from './settings.js'

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'pairs-'))

const manager: Actor = { role: 'admin', label: 'key:manage' }

/** A refusal with its status and sentence. */
const refused =
  (status: number, message: string) =>
  (error: unknown): boolean => {
    assert(error instanceof AddressRefusal, String(error))
    assert.equal(error.message, message)
    assert.equal(error.status, status)
    return true
  }

describe('The address pool', function () {
  let clock: number
  let database: MasterDatabase
  let settings: Settings
  let a: FakeCloud
  let b: FakeCloud
  let accounts: CloudAccount[]
  let asked: string[]
  let edits: number
  let pairs: AddressPairs
  const account = (
    id: string,
    provider: 'digitalocean' | 'nomac' = 'digitalocean',
  ): CloudAccount => ({ id, name: id, provider, key: `key-${id}` })

  beforeEach(() => {
    const dir = root()
    clock = 1796032800000
    database = new MasterDatabase(
      new DatabaseSync(path.join(dir, 'master.sqlite')),
      () => clock,
    )
    edits = 0
    database.edits.add(() => {
      edits++
    })
    settings = new Settings(database)
    settings.register('addressPairs', addressPairsArea)
    a = new FakeCloud(dir)
    b = new FakeCloud(dir)
    seedAccountA(a)
    seedAccountB(b)
    accounts = [account('do-a')]
    asked = []
    pairs = new AddressPairs({
      database,
      settings,
      accounts: (): CloudAccount[] => accounts,
      providerOf: (id): CloudProvider | undefined => {
        asked.push(id)
        return id === 'do-a' ? a : id === 'do-b' ? b : undefined
      },
    })
  })

  const audit = (): string[] =>
    (
      database.db
        .prepare('SELECT action,target FROM audit ORDER BY id')
        .all() as Array<{ action: string; target: string }>
    ).map((row) => `${row.action} ${row.target}`)
  const rows = (): unknown[] =>
    database.db
      .prepare(
        'SELECT name,machine,droplet,state,via,release_via FROM address_assignments ORDER BY id',
      )
      .all()
      .map((row) => ({ ...row }))
  const states = (): Record<string, string> =>
    Object.fromEntries(
      pairs.list(false).pairs.map((pair) => [pair.name, pair.state]),
    )

  describe('candidates', () => {
    it('lists the A records on reserved IPs with their region, pool and holder, and skips a name with two records', async () => {
      insertMachine(database.db, 'tm-aaaaaaaaaa', 'do-a', '601')
      a.assignOutside('203.0.113.12', '601')
      a.assignOutside('203.0.113.11', '999')
      await pairs.import(manager, { names: ['pair-1.example.com'] })
      assert.deepEqual(await pairs.candidates(undefined), {
        account: 'do-a',
        candidates: [
          {
            name: 'alias.example.com',
            ip: '203.0.113.12',
            region: 'sfo3',
            domain: 'example.com',
            inPool: false,
            held: 'mason',
          },
          {
            name: 'pair-1.example.com',
            ip: '203.0.113.10',
            region: 'nyc3',
            domain: 'example.com',
            inPool: true,
            held: 'free',
          },
          {
            name: 'pair-2.example.com',
            ip: '203.0.113.11',
            region: 'nyc3',
            domain: 'example.com',
            inPool: false,
            held: 'outside',
          },
          {
            name: 'pair-3.example.com',
            ip: '203.0.113.12',
            region: 'sfo3',
            domain: 'example.com',
            inPool: false,
            held: 'mason',
          },
        ],
        skipped: [
          {
            name: 'twice.example.com',
            reason: 'twice.example.com has 2 A records',
          },
        ],
      })
      // A reserved IP that goes away takes its names with it.
      a.removeReservedIp('203.0.113.12')
      a.unassignOutside('203.0.113.11')
      const after = await pairs.candidates('do-a')
      assert.deepEqual(
        after.candidates.map((entry) => `${entry.name} ${entry.held}`),
        ['pair-1.example.com free', 'pair-2.example.com free'],
      )
      // No candidate read writes DNS.
      assert.deepEqual(
        a.dnsCalls.filter((call) => call !== 'list'),
        [],
      )
    })

    it('names the account: the only one, else 400; unknown, NoMac and keyless ones are 404; a provider error is 502', async () => {
      accounts = [account('do-a'), account('do-b'), account('mac', 'nomac')]
      await assert.rejects(
        pairs.candidates(undefined),
        refused(400, 'Name the account: do-a, do-b'),
      )
      assert.deepEqual(
        (await pairs.candidates('do-b')).candidates.map((entry) => entry.name),
        ['example.net'],
      )
      for (const id of ['nope', 'mac'])
        await assert.rejects(
          pairs.candidates(id),
          refused(404, `No DigitalOcean account named ${id}`),
        )
      accounts = [account('do-c')]
      await assert.rejects(
        pairs.candidates(undefined),
        refused(404, 'No DigitalOcean account named do-c'),
      )
      accounts = [account('mac', 'nomac')]
      await assert.rejects(
        pairs.candidates(undefined),
        refused(404, 'No DigitalOcean account'),
      )
      accounts = [account('do-a')]
      a.reservedIps = async (): Promise<never> => {
        throw new ProviderError(
          'DigitalOcean GET /reserved_ips: 401 Unable to authenticate you',
          'auth',
        )
      }
      await assert.rejects(
        pairs.candidates(undefined),
        refused(
          502,
          'DigitalOcean GET /reserved_ips: 401 Unable to authenticate you',
        ),
      )
      a.reservedIps = async (): Promise<never> => {
        throw new Error('a bug')
      }
      await assert.rejects(pairs.candidates(undefined), /a bug/)
      // A provider without reserved IPs.
      a.reservedIps = undefined as unknown as FakeCloud['reservedIps']
      await assert.rejects(
        pairs.candidates(undefined),
        refused(502, 'Account do-a cannot list reserved IPs and A records'),
      )
    })
  })

  describe('import', () => {
    it('adds every name with its record, one audit row per name and no addressPairs.create row, and marks an edit', async () => {
      const answer = await pairs.import(manager, {
        names: ['pair-3.example.com', 'pair-1.example.com'],
      })
      assert.deepEqual(answer, {
        pairs: [
          {
            name: 'pair-1.example.com',
            ip: '203.0.113.10',
            account: 'do-a',
            region: 'nyc3',
            state: 'free',
          },
          {
            name: 'pair-3.example.com',
            ip: '203.0.113.12',
            account: 'do-a',
            region: 'sfo3',
            state: 'free',
          },
        ],
      })
      assert.deepEqual(pairs.pool(), [
        {
          name: 'pair-1.example.com',
          ip: '203.0.113.10',
          account: 'do-a',
          region: 'nyc3',
          domain: 'example.com',
          label: 'pair-1',
          recordId: '1',
          addedAt: clock,
          addedBy: 'key:manage',
        },
        {
          name: 'pair-3.example.com',
          ip: '203.0.113.12',
          account: 'do-a',
          region: 'sfo3',
          domain: 'example.com',
          label: 'pair-3',
          recordId: '3',
          addedAt: clock,
          addedBy: 'key:manage',
        },
      ])
      assert.deepEqual(audit(), [
        'addressPair.import pair-3.example.com',
        'addressPair.import pair-1.example.com',
      ])
      assert(edits >= 1, 'the import is a settings edit')
      assert.equal(
        (
          database.db
            .prepare(
              "SELECT updated_by FROM settings WHERE area='addressPairs'",
            )
            .get() as { updated_by: string }
        ).updated_by,
        'key:manage',
      )
      // The apex of a second account's domain, named with its account.
      accounts = [account('do-a'), account('do-b')]
      await pairs.import(manager, { account: 'do-b', names: ['example.net'] })
      assert.deepEqual(
        pairs.pool().map((pair) => `${pair.name} ${pair.label}`),
        [
          'example.net @',
          'pair-1.example.com pair-1',
          'pair-3.example.com pair-3',
        ],
      )
    })

    it('adds none when one name fails, and refuses names and IPs already in the pool', async () => {
      await assert.rejects(
        pairs.import(manager, {
          names: ['pair-1.example.com', 'www.example.com'],
        }),
        refused(
          422,
          'www.example.com is not an A record of a reserved IP in do-a',
        ),
      )
      await assert.rejects(
        pairs.import(manager, { names: ['twice.example.com'] }),
        refused(
          422,
          'twice.example.com is not an A record of a reserved IP in do-a',
        ),
      )
      assert.deepEqual(pairs.pool(), [])
      assert.deepEqual(audit(), [])
      await pairs.import(manager, { names: ['pair-3.example.com'] })
      await assert.rejects(
        pairs.import(manager, { names: ['pair-3.example.com'] }),
        refused(409, 'pair-3.example.com is already in the pool'),
      )
      await assert.rejects(
        pairs.import(manager, { names: ['alias.example.com'] }),
        refused(
          409,
          '203.0.113.12 is already in the pool as pair-3.example.com',
        ),
      )
      a.addRecord('example.com', 'other', '203.0.113.10')
      await assert.rejects(
        pairs.import(manager, {
          names: ['pair-1.example.com', 'other.example.com'],
        }),
        refused(
          409,
          '203.0.113.10 is already in the pool as pair-1.example.com',
        ),
      )
      assert.deepEqual(
        pairs.pool().map((pair) => pair.name),
        ['pair-3.example.com'],
      )
    })

    it('re-reads each name live, and checks the pool again after the read', async () => {
      // The record moved off the reserved IP since the candidates were listed.
      a.setRecord('example.com', '2', '198.51.100.9')
      await assert.rejects(
        pairs.import(manager, { names: ['pair-2.example.com'] }),
        refused(
          422,
          'pair-2.example.com is not an A record of a reserved IP in do-a',
        ),
      )
      // Someone imports the same name while DigitalOcean answers.
      const domains = a.domains.bind(a)
      let raced = false
      a.domains = async (): Promise<string[]> => {
        if (!raced) {
          raced = true
          await pairs.import(manager, { names: ['pair-1.example.com'] })
        }
        return await domains()
      }
      await assert.rejects(
        pairs.import(manager, { names: ['pair-1.example.com'] }),
        refused(409, 'pair-1.example.com is already in the pool'),
      )
      assert.deepEqual(audit(), ['addressPair.import pair-1.example.com'])
    })

    it('reads the body: names a list of DNS names, each once, and account an ID', async () => {
      for (const [body, sentence] of [
        [undefined, 'names is a list of DNS names'],
        [{}, 'names is a list of DNS names'],
        [{ names: [] }, 'names is a list of DNS names'],
        [{ names: [''] }, 'names is a list of DNS names'],
        [{ names: [7] }, 'names is a list of DNS names'],
        [{ names: ['a'.repeat(254)] }, 'names is a list of DNS names'],
        [{ names: 'pair-1.example.com' }, 'names is a list of DNS names'],
        [
          { names: ['pair-1.example.com', 'pair-1.example.com'] },
          'pair-1.example.com is named twice',
        ],
        [
          { account: 3, names: ['pair-1.example.com'] },
          'account is a cloud account ID',
        ],
      ] as Array<[unknown, string]>)
        await assert.rejects(
          pairs.import(manager, body),
          refused(400, sentence),
          JSON.stringify(body),
        )
      await assert.rejects(
        pairs.import(manager, { account: 'nope', names: ['x'] }),
        refused(404, 'No DigitalOcean account named nope'),
      )
    })
  })

  describe('removal and the account', () => {
    it('removes a free pair without asking DigitalOcean, and refuses one a machine holds', async () => {
      await pairs.import(manager, {
        names: [
          'pair-1.example.com',
          'pair-2.example.com',
          'pair-3.example.com',
        ],
      })
      assert.deepEqual(pairs.usedBy('do-a'), [
        'address pair pair-1.example.com',
        'address pair pair-2.example.com',
        'address pair pair-3.example.com',
      ])
      assert.deepEqual(pairs.usedBy('do-b'), [])
      insertClaim(
        database.db,
        'pair-2.example.com',
        '203.0.113.11',
        'do-a',
        'tm-aaaaaaaaaa',
        'pending',
      )
      insertClaim(
        database.db,
        'pair-3.example.com',
        '203.0.113.12',
        'do-a',
        'tm-bbbbbbbbbb',
        'assigned',
      )
      asked.length = 0
      a.ipCalls.length = 0
      assert.deepEqual(pairs.remove(manager, 'pair-1.example.com'), {
        removed: 'pair-1.example.com',
      })
      assert.throws(
        () => pairs.remove(manager, 'pair-2.example.com'),
        refused(409, 'Release pair-2.example.com from tm-aaaaaaaaaa first'),
      )
      assert.throws(
        () => pairs.remove(manager, 'pair-3.example.com'),
        refused(409, 'Release pair-3.example.com from tm-bbbbbbbbbb first'),
      )
      assert.throws(
        () => pairs.remove(manager, 'pair-1.example.com'),
        refused(404, 'No address pair pair-1.example.com'),
      )
      assert.deepEqual(asked, [])
      assert.deepEqual(a.ipCalls, [])
      assert.deepEqual(
        pairs.pool().map((pair) => pair.name),
        ['pair-2.example.com', 'pair-3.example.com'],
      )
      assert.deepEqual(audit().slice(-1), [
        'addressPair.remove pair-1.example.com',
      ])
      assert.deepEqual(pairs.usedBy('do-a'), [
        'address pair pair-2.example.com',
        'address pair pair-3.example.com',
      ])
    })

    it('removes an outside pair and closes its row with removed, and drops an invalid finding', async () => {
      await pairs.import(manager, {
        names: ['pair-1.example.com', 'pair-2.example.com'],
      })
      pairs.markOutside('pair-1.example.com', '999', manager)
      pairs.markInvalid(
        'pair-2.example.com',
        'pair-2.example.com has 2 A records',
      )
      pairs.remove(manager, 'pair-1.example.com')
      pairs.remove(manager, 'pair-2.example.com')
      assert.deepEqual(rows(), [
        {
          name: 'pair-1.example.com',
          machine: null,
          droplet: '999',
          state: 'released',
          via: 'reconcile',
          release_via: 'removed',
        },
      ])
      await pairs.import(manager, {
        names: ['pair-1.example.com', 'pair-2.example.com'],
      })
      assert.deepEqual(states(), {
        'pair-1.example.com': 'free',
        'pair-2.example.com': 'free',
      })
    })
  })

  describe('listing', () => {
    it('answers each state, the holding machine, and only free pairs when asked', async () => {
      accounts = [account('do-a'), account('do-b')]
      await pairs.import(manager, {
        account: 'do-a',
        names: [
          'pair-1.example.com',
          'pair-2.example.com',
          'pair-3.example.com',
        ],
      })
      await pairs.import(manager, { account: 'do-b', names: ['example.net'] })
      insertClaim(
        database.db,
        'pair-1.example.com',
        '203.0.113.10',
        'do-a',
        'tm-aaaaaaaaaa',
        'pending',
      )
      insertClaim(
        database.db,
        'pair-2.example.com',
        '203.0.113.11',
        'do-a',
        'tm-bbbbbbbbbb',
        'assigned',
      )
      pairs.markOutside('pair-3.example.com', '999', manager)
      assert.deepEqual(pairs.list(false), {
        pairs: [
          {
            name: 'example.net',
            ip: '203.0.113.13',
            account: 'do-b',
            region: 'sfo3',
            state: 'free',
          },
          {
            name: 'pair-1.example.com',
            ip: '203.0.113.10',
            account: 'do-a',
            region: 'nyc3',
            state: 'pending',
            machine: 'tm-aaaaaaaaaa',
          },
          {
            name: 'pair-2.example.com',
            ip: '203.0.113.11',
            account: 'do-a',
            region: 'nyc3',
            state: 'assigned',
            machine: 'tm-bbbbbbbbbb',
            assignedAt: 1796032800000,
          },
          {
            name: 'pair-3.example.com',
            ip: '203.0.113.12',
            account: 'do-a',
            region: 'sfo3',
            state: 'outside',
          },
        ],
      })
      assert.deepEqual(
        pairs.list(true).pairs.map((pair) => pair.name),
        ['example.net'],
      )
      // invalid wins over an open row, and keeps the holding machine.
      pairs.markInvalid('pair-2.example.com', 'the reserved IP is odd')
      pairs.markInvalid('example.net', 'example.net has 2 A records')
      assert.deepEqual(pairs.list(false).pairs[2], {
        name: 'pair-2.example.com',
        ip: '203.0.113.11',
        account: 'do-a',
        region: 'nyc3',
        state: 'invalid',
        machine: 'tm-bbbbbbbbbb',
        assignedAt: 1796032800000,
        reason: 'the reserved IP is odd',
      })
      assert.deepEqual(pairs.list(true).pairs, [])
      pairs.clearFinding('example.net')
      assert.deepEqual(
        pairs.list(true).pairs.map((pair) => pair.name),
        ['example.net'],
      )
    })

    it('opens one outside row per droplet, closes it on clearFinding, and reads a gone row as invalid', async () => {
      await pairs.import(manager, {
        names: ['pair-1.example.com', 'pair-2.example.com'],
      })
      pairs.markOutside('pair-1.example.com', '901', manager)
      // The same droplet keeps the row.
      pairs.markOutside('pair-1.example.com', '901', manager)
      clock += 60_000
      // Another droplet closes it first.
      pairs.markOutside('pair-1.example.com', '902', manager)
      assert.equal(states()['pair-1.example.com'], 'outside')
      pairs.clearFinding('pair-1.example.com')
      assert.equal(states()['pair-1.example.com'], 'free')
      assert.deepEqual(rows(), [
        {
          name: 'pair-1.example.com',
          machine: null,
          droplet: '901',
          state: 'released',
          via: 'reconcile',
          release_via: 'reconcile',
        },
        {
          name: 'pair-1.example.com',
          machine: null,
          droplet: '902',
          state: 'released',
          via: 'reconcile',
          release_via: 'reconcile',
        },
      ])
      // A gone row (a reserved IP that no longer exists) reads invalid, and
      // markOutside closes it before its own row.
      database.db
        .prepare(
          "INSERT INTO address_assignments(name,ip,account,state,claimed_by,via,created_at) VALUES('pair-2.example.com','203.0.113.11','do-a','gone','master reconcile','reconcile',?)",
        )
        .run(clock)
      assert.deepEqual(pairs.list(false).pairs[1], {
        name: 'pair-2.example.com',
        ip: '203.0.113.11',
        account: 'do-a',
        region: 'nyc3',
        state: 'invalid',
        reason: 'the reserved IP 203.0.113.11 is gone',
      })
      pairs.markOutside('pair-2.example.com', '903', manager)
      assert.equal(states()['pair-2.example.com'], 'outside')
      pairs.clearFinding('pair-2.example.com')
      // clearFinding on a free pair changes nothing.
      pairs.clearFinding('pair-2.example.com')
      assert.equal(states()['pair-2.example.com'], 'free')
      assert.deepEqual(
        rows()
          .slice(2)
          .map((row) => (row as { release_via: string }).release_via),
        ['reconcile', 'reconcile'],
      )
    })

    it('refuses to mark outside a pair a machine holds, or one not in the pool', async () => {
      await pairs.import(manager, { names: ['pair-1.example.com'] })
      insertClaim(
        database.db,
        'pair-1.example.com',
        '203.0.113.10',
        'do-a',
        'tm-aaaaaaaaaa',
        'assigned',
      )
      assert.throws(
        () => pairs.markOutside('pair-1.example.com', '999', manager),
        /pair-1.example.com is held by tm-aaaaaaaaaa/,
      )
      assert.throws(
        () => pairs.markOutside('nope.example.com', '999', manager),
        /No address pair nope.example.com/,
      )
      assert.equal(states()['pair-1.example.com'], 'assigned')
    })
  })

  describe('the addressPairs area', () => {
    it('refuses every write through the settings API, and reads back the stored pool', async () => {
      await assert.rejects(
        settings.set(localOperator, 'addressPairs', { pairs: [] }),
        (error: unknown) =>
          error instanceof Forbidden &&
          error.message === 'Address pairs are changed with mason address',
      )
      // Changing it needs testMachines.manage as well.
      await assert.rejects(
        settings.set({ role: 'manager', label: 'key:m' }, 'addressPairs', {
          pairs: [],
        }),
        Forbidden,
      )
      assert.deepEqual(storedPairs(undefined), [])
      await pairs.import(manager, { names: ['pair-1.example.com'] })
      assert.deepEqual(
        (settings.get(localOperator, 'addressPairs') as { pairs: unknown[] })
          .pairs.length,
        1,
      )
    })
  })
})
