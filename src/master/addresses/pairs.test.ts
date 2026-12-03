import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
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
import { MachineRefusal, type MachineRequest } from '../machines/machines.js'
import type { MachineProvider, PlatformOffer } from '../machines/providers.js'
import { AddressPairs, AddressRefusal, releaseVia } from './pairs.js'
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
  describe('claims', () => {
    /** do-a's pool: pair-1 and pair-2 in nyc3, pair-3 in sfo3; do-b's example.net in sfo3. */
    const pool = async (): Promise<void> => {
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
    }
    const lease: Actor = { role: 'manager', label: 'key:k1' }
    const machine = (
      id: string,
      overrides: Record<string, string | null> = {},
      droplet = `d-${id}`,
    ): void => {
      insertMachine(database.db, id, 'do-a', droplet)
      for (const [column, value] of Object.entries(overrides))
        database.db
          .prepare(`UPDATE test_machines SET ${column}=? WHERE id=?`)
          .run(value, id)
    }

    it('refuses with each sentence, before asking DigitalOcean', async () => {
      await pool()
      machine('m-creating', { state: 'creating' })
      machine('m-fixture', { provider: 'fixture', account: null })
      machine('m-nodroplet', { provider_id: null })
      machine('m-b', { account: 'do-b' })
      machine('m-1')
      machine('m-2')
      machine('m-3')
      const cases: Array<[string, string | undefined, number, string]> = [
        ['m-nope', undefined, 404, 'No test machine m-nope'],
        ['m-creating', undefined, 409, 'Machine m-creating is creating'],
        [
          'm-fixture',
          undefined,
          409,
          'Machine m-fixture cannot take an address pair',
        ],
        [
          'm-nodroplet',
          undefined,
          409,
          'Machine m-nodroplet cannot take an address pair',
        ],
        ['m-b', undefined, 409, 'Machine m-b cannot take an address pair'],
        ['m-1', 'nope.example.com', 404, 'No address pair nope.example.com'],
        [
          'm-1',
          'pair-3.example.com',
          409,
          'Address pair pair-3.example.com is in sfo3; machine m-1 is in nyc3',
        ],
        [
          'm-1',
          'example.net',
          409,
          'Address pair example.net belongs to account do-b; machine m-1 to do-a',
        ],
      ]
      for (const [id, name, status, sentence] of cases)
        await assert.rejects(
          pairs.claim(lease, id, name),
          refused(status, sentence),
        )
      assert.deepEqual(a.ipCalls, [])
      await pairs.claim(lease, 'm-1', 'pair-1.example.com')
      await assert.rejects(
        pairs.claim(lease, 'm-1', undefined),
        refused(409, 'Machine m-1 already has pair-1.example.com'),
      )
      await assert.rejects(
        pairs.claim(lease, 'm-2', 'pair-1.example.com'),
        refused(409, 'Address pair pair-1.example.com is assigned'),
      )
      // With no name, the first free pair by name; then none is left.
      assert.equal(
        (await pairs.claim(lease, 'm-2', undefined)).name,
        'pair-2.example.com',
      )
      await assert.rejects(
        pairs.claim(lease, 'm-3', undefined),
        refused(409, 'No free address pair in nyc3'),
      )
      // An invalid pair is not free.
      database.db
        .prepare("UPDATE test_machines SET region='sfo3' WHERE id='m-3'")
        .run()
      pairs.markInvalid('pair-3.example.com', 'drifted')
      await assert.rejects(
        pairs.claim(lease, 'm-3', 'pair-3.example.com'),
        refused(409, 'Address pair pair-3.example.com is invalid'),
      )
    })

    it('assigns the IP once, records the row and the audit, and answers the pair', async () => {
      await pool()
      machine('m-1')
      clock = 1796032900000
      const before = edits
      assert.deepEqual(await pairs.claim(lease, 'm-1', undefined), {
        name: 'pair-1.example.com',
        ip: '203.0.113.10',
        region: 'nyc3',
        machine: 'm-1',
        assignedAt: 1796032900000,
      })
      assert.deepEqual(a.ipCalls, [
        'read 203.0.113.10',
        'assign 203.0.113.10 d-m-1',
      ])
      assert.equal((await a.reservedIp('203.0.113.10'))?.dropletId, 'd-m-1')
      assert.deepEqual(rows(), [
        {
          name: 'pair-1.example.com',
          machine: 'm-1',
          droplet: 'd-m-1',
          state: 'assigned',
          via: 'request',
          release_via: null,
        },
      ])
      assert.deepEqual(audit().slice(-1), [
        'addressPair.claim pair-1.example.com m-1',
      ])
      assert.deepEqual(pairs.pairOf('m-1'), {
        name: 'pair-1.example.com',
        ip: '203.0.113.10',
      })
      assert.deepEqual(pairs.initEnv('m-1'), {
        MASON_ADDRESS_NAME: 'pair-1.example.com',
        MASON_ADDRESS_IP: '203.0.113.10',
      })
      assert.equal(pairs.pairOf('m-2'), undefined)
      assert.equal(pairs.initEnv('m-2'), undefined)
      assert.equal(states()['pair-1.example.com'], 'assigned')
      // A claim is hourly state, not a settings edit.
      assert.equal(edits, before)
      // An IP DigitalOcean already shows on the droplet is not assigned again.
      machine('m-2')
      a.assignOutside('203.0.113.11', 'd-m-2')
      a.ipCalls.length = 0
      await pairs.claim(lease, 'm-2', 'pair-2.example.com')
      assert.deepEqual(a.ipCalls, ['read 203.0.113.11'])
      assert.equal(states()['pair-2.example.com'], 'assigned')
    })

    it('refuses a pair DigitalOcean has on another droplet, and marks it outside', async () => {
      await pool()
      machine('m-1')
      a.assignOutside('203.0.113.10', '999')
      await assert.rejects(
        pairs.claim(lease, 'm-1', 'pair-1.example.com'),
        refused(
          409,
          'Address pair pair-1.example.com is assigned outside Mason',
        ),
      )
      assert.deepEqual(rows(), [
        {
          name: 'pair-1.example.com',
          machine: 'm-1',
          droplet: null,
          state: 'released',
          via: 'request',
          release_via: 'failed',
        },
        {
          name: 'pair-1.example.com',
          machine: null,
          droplet: '999',
          state: 'outside',
          via: 'reconcile',
          release_via: null,
        },
      ])
      assert.equal(states()['pair-1.example.com'], 'outside')
      assert.deepEqual(a.ipCalls, ['read 203.0.113.10'])
      assert(!audit().some((line) => line.startsWith('addressPair.claim')))
    })

    it('answers a provider error with 502 and closes the row', async () => {
      await pool()
      machine('m-1')
      a.assignReservedIp = async (): Promise<never> => {
        throw new ProviderError(
          'DigitalOcean POST /reserved_ips/203.0.113.10/actions: 422 busy',
          'other',
        )
      }
      await assert.rejects(
        pairs.claim(lease, 'm-1', undefined),
        refused(
          502,
          'DigitalOcean POST /reserved_ips/203.0.113.10/actions: 422 busy',
        ),
      )
      assert.deepEqual(
        rows().map((row) => (row as { release_via: string }).release_via),
        ['failed'],
      )
      assert.equal(states()['pair-1.example.com'], 'free')
      // A provider that cannot assign reserved IPs.
      machine('m-2')
      ;(a as { reservedIp?: unknown }).reservedIp = undefined
      await assert.rejects(
        pairs.claim(lease, 'm-2', 'pair-2.example.com'),
        refused(502, 'Account do-a cannot assign reserved IPs'),
      )
    })

    it('gives one of two concurrent claims of a pair, and refuses the other', async () => {
      await pool()
      machine('m-1')
      machine('m-2')
      const release = a.holdIp('assign')
      const first = pairs.claim(lease, 'm-1', 'pair-1.example.com')
      const second = pairs.claim(lease, 'm-2', 'pair-1.example.com')
      await delay(20)
      assert.equal(states()['pair-1.example.com'], 'pending')
      release()
      const [one, two] = await Promise.allSettled([first, second])
      assert.equal(one.status, 'fulfilled')
      assert.equal(two.status, 'rejected')
      refused(
        409,
        'Address pair pair-1.example.com is assigned',
      )((two as PromiseRejectedResult).reason)
      assert.deepEqual(
        a.ipCalls.filter((call) => call.startsWith('assign')),
        ['assign 203.0.113.10 d-m-1'],
      )
    })

    it('picks the next free pair for a claim with no name when the one it picked is taken before its lock', async () => {
      await pool()
      machine('m-1')
      machine('m-2')
      machine('m-3', { state: 'creating' })
      // The unnamed claim picks pair-1 now and waits for its lock; a named
      // claim and a hold take pair-1 first.
      const named = pairs.claim(lease, 'm-1', 'pair-1.example.com')
      const unnamed = pairs.claim(lease, 'm-2', undefined)
      assert.deepEqual(await named, {
        name: 'pair-1.example.com',
        ip: '203.0.113.10',
        region: 'nyc3',
        machine: 'm-1',
        assignedAt: clock,
      })
      assert.equal((await unnamed).name, 'pair-2.example.com')
      await pairs.release(lease, 'm-2')
      const late = pairs.claim(lease, 'm-2', undefined)
      pairs.hold(
        'm-3',
        {
          os: 'ubuntu',
          version: '*',
          ttlMinutes: 30,
          purpose: 'p',
          labels: [],
          addressPair: true,
          addressPairName: 'pair-2.example.com',
        },
        { name: 'digitalocean', account: 'do-a' } as MachineProvider,
        {
          os: 'ubuntu',
          version: '24.04',
          arch: 'x64',
          image: 'ubuntu-24-04-x64',
          region: 'nyc3',
          sizes: [],
          capabilities: { publicIp: true, addressPair: true, snapshot: true },
          reach: 'inbound',
        },
        lease,
      )
      // pair-2 was the only free pair in nyc3: no free pair now.
      await assert.rejects(late, refused(409, 'No free address pair in nyc3'))
      assert.equal(pairs.claimOf('m-3')?.name, 'pair-2.example.com')
    })
  })

  describe('release', () => {
    const lease: Actor = { role: 'manager', label: 'key:k1' }
    beforeEach(async () => {
      await pairs.import(manager, {
        names: ['pair-1.example.com', 'pair-2.example.com'],
      })
      insertMachine(database.db, 'm-1', 'do-a', 'd-1')
      insertMachine(database.db, 'm-2', 'do-a', 'd-2')
    })

    it('unassigns, closes the row and audits; a machine with no pair is 404', async () => {
      await pairs.claim(lease, 'm-1', undefined)
      a.ipCalls.length = 0
      assert.deepEqual(await pairs.release(manager, 'm-1'), {
        released: 'pair-1.example.com',
      })
      assert.deepEqual(a.ipCalls, [
        'read 203.0.113.10',
        'unassign 203.0.113.10',
      ])
      assert.equal((await a.reservedIp('203.0.113.10'))?.dropletId, undefined)
      assert.deepEqual(
        rows().map((row) => {
          const { state, release_via: via } = row as {
            state: string
            release_via: string
          }
          return `${state} ${via}`
        }),
        ['released request'],
      )
      assert.deepEqual(audit().slice(-2), [
        'addressPair.claim pair-1.example.com m-1',
        'addressPair.release pair-1.example.com m-1',
      ])
      assert.equal(states()['pair-1.example.com'], 'free')
      await assert.rejects(
        pairs.release(manager, 'm-1'),
        refused(404, 'Machine m-1 has no address pair'),
      )
      await assert.rejects(
        pairs.release(manager, 'm-9'),
        refused(404, 'Machine m-9 has no address pair'),
      )
    })

    it('answers an unassign error with 502 and keeps the claim', async () => {
      await pairs.claim(lease, 'm-1', undefined)
      a.unassignReservedIp = async (): Promise<never> => {
        throw new ProviderError('DigitalOcean: 503 down', 'unavailable')
      }
      await assert.rejects(
        pairs.release(manager, 'm-1'),
        refused(502, 'DigitalOcean: 503 down'),
      )
      assert.equal(states()['pair-1.example.com'], 'assigned')
    })

    it('leaves an IP moved off the machine’s droplet where it is and closes the claim', async () => {
      await pairs.claim(lease, 'm-1', undefined)
      a.assignOutside('203.0.113.10', '999')
      a.ipCalls.length = 0
      assert.deepEqual(await pairs.release(manager, 'm-1'), {
        released: 'pair-1.example.com',
      })
      assert.deepEqual(a.ipCalls, ['read 203.0.113.10'])
      assert.equal(a.reservedIpList.get('203.0.113.10')!.dropletId, '999')
      assert.equal(pairs.claimOf('m-1'), undefined)
      assert.deepEqual(audit().slice(-1), [
        'addressPair.release pair-1.example.com m-1',
      ])
    })

    it('leaves an IP an outside move holds on the machine’s droplet where the move puts it', async () => {
      await pairs.claim(lease, 'm-1', undefined)
      const move = a.lockIp('203.0.113.10')
      a.ipCalls.length = 0
      const releasing = pairs.release(manager, 'm-1')
      await delay(5)
      // The read shows the IP locked, still on the machine's droplet.
      assert.deepEqual(a.ipCalls, ['read 203.0.113.10'])
      move('999')
      assert.deepEqual(await releasing, { released: 'pair-1.example.com' })
      assert.deepEqual(a.ipCalls, ['read 203.0.113.10'])
      assert.equal(a.reservedIpList.get('203.0.113.10')!.dropletId, '999')
      assert.equal(pairs.claimOf('m-1'), undefined)
    })

    it('closes a held pair that was never assigned without asking DigitalOcean', async () => {
      insertClaim(
        database.db,
        'pair-2.example.com',
        '203.0.113.11',
        'do-a',
        'm-2',
        'pending',
      )
      assert.deepEqual(await pairs.release(manager, 'm-2'), {
        released: 'pair-2.example.com',
      })
      assert.deepEqual(a.ipCalls, [])
    })
  })

  describe('at create', () => {
    const lease: Actor = { role: 'manager', label: 'key:k1' }
    const request = (extra: Partial<MachineRequest> = {}): MachineRequest => ({
      os: 'ubuntu',
      version: '*',
      ttlMinutes: 30,
      purpose: 'p',
      labels: [],
      addressPair: true,
      ...extra,
    })
    const offer = (region: string): PlatformOffer => ({
      os: 'ubuntu',
      version: '24.04',
      arch: 'x64',
      image: 'ubuntu-24-04-x64',
      region,
      sizes: [],
      capabilities: { publicIp: true, addressPair: true, snapshot: true },
      reach: 'inbound',
    })
    const provider = (name: string, account?: string): MachineProvider =>
      ({ name, ...(account == null ? {} : { account }) }) as MachineProvider
    const machineRefused =
      (sentence: string) =>
      (error: unknown): boolean => {
        assert(error instanceof MachineRefusal, String(error))
        assert.equal(error.status, 422)
        assert.equal(error.message, sentence)
        return true
      }
    beforeEach(async () => {
      accounts = [account('do-a'), account('do-b')]
      await pairs.import(manager, {
        account: 'do-a',
        names: ['pair-1.example.com', 'pair-3.example.com'],
      })
    })

    it('filters offers to an account and region with a free pair, or the named pair’s', () => {
      assert.equal(pairs.filter(request({ addressPair: false })), undefined)
      assert.equal(pairs.filter(request({ addressPair: undefined })), undefined)
      const any = pairs.filter(request())!
      const holds = (
        filter: typeof any,
        name: string,
        account: string | undefined,
        region: string,
      ): boolean => filter.holds(provider(name, account), offer(region))
      assert.equal(holds(any, 'digitalocean', 'do-a', 'nyc3'), true)
      assert.equal(holds(any, 'digitalocean', 'do-a', 'sfo3'), true)
      assert.equal(holds(any, 'digitalocean', 'do-a', 'ams3'), false)
      assert.equal(holds(any, 'digitalocean', 'do-b', 'nyc3'), false)
      assert.equal(holds(any, 'fixture', undefined, 'nyc3'), false)
      assert.equal(
        any.refusal('ubuntu 24.04'),
        'No free address pair in a region that offers ubuntu 24.04',
      )
      const named = pairs.filter(
        request({ addressPairName: 'pair-3.example.com' }),
      )!
      assert.equal(holds(named, 'digitalocean', 'do-a', 'sfo3'), true)
      assert.equal(holds(named, 'digitalocean', 'do-a', 'nyc3'), false)
      assert.equal(holds(named, 'digitalocean', 'do-b', 'sfo3'), false)
      // A held pair no longer counts (for a request made after it).
      insertClaim(
        database.db,
        'pair-1.example.com',
        '203.0.113.10',
        'do-a',
        'm-1',
        'assigned',
      )
      assert.equal(holds(any, 'digitalocean', 'do-a', 'nyc3'), true)
      assert.equal(
        holds(pairs.filter(request())!, 'digitalocean', 'do-a', 'nyc3'),
        false,
      )
      assert.throws(
        () => pairs.filter(request({ addressPairName: 'pair-1.example.com' })),
        machineRefused('Address pair pair-1.example.com is assigned'),
      )
      assert.throws(
        () => pairs.filter(request({ addressPairName: 'nope.example.com' })),
        machineRefused('No address pair nope.example.com'),
      )
      pairs.markOutside('pair-3.example.com', '999', manager)
      assert.throws(
        () => pairs.filter(request({ addressPairName: 'pair-3.example.com' })),
        machineRefused('Address pair pair-3.example.com is outside'),
      )
      pairs.clearFinding('pair-3.example.com')
      pairs.markInvalid('pair-3.example.com', 'drifted')
      assert.throws(
        () => pairs.filter(request({ addressPairName: 'pair-3.example.com' })),
        machineRefused('Address pair pair-3.example.com is invalid'),
      )
    })

    it('holds the pair in the machine’s transaction, or refuses and writes nothing', () => {
      insertMachine(database.db, 'm-1', 'do-a', 'd-1', 'creating')
      pairs.hold(
        'm-1',
        request(),
        provider('digitalocean', 'do-a'),
        offer('nyc3'),
        lease,
      )
      assert.deepEqual(rows(), [
        {
          name: 'pair-1.example.com',
          machine: 'm-1',
          droplet: null,
          state: 'pending',
          via: 'create',
          release_via: null,
        },
      ])
      assert.equal(states()['pair-1.example.com'], 'pending')
      for (const [extra, region, sentence] of [
        [
          {},
          'nyc3',
          'No free address pair in a region that offers ubuntu 24.04',
        ],
        [
          {},
          'ams3',
          'No free address pair in a region that offers ubuntu 24.04',
        ],
        [
          { addressPairName: 'pair-1.example.com' },
          'nyc3',
          'Address pair pair-1.example.com is pending',
        ],
        [
          { addressPairName: 'nope.example.com' },
          'nyc3',
          'No address pair nope.example.com',
        ],
        [
          { addressPairName: 'pair-3.example.com' },
          'nyc3',
          'No free address pair in a region that offers ubuntu 24.04',
        ],
      ] as Array<[Partial<MachineRequest>, string, string]>)
        assert.throws(
          () =>
            pairs.hold(
              'm-2',
              request(extra),
              provider('digitalocean', 'do-a'),
              offer(region),
              lease,
            ),
          machineRefused(sentence),
        )
      assert.throws(
        () =>
          pairs.hold(
            'm-2',
            request(),
            provider('fixture'),
            offer('nyc3'),
            lease,
          ),
        MachineRefusal,
      )
      assert.equal(rows().length, 1)
    })

    it('assigns a held pair once the machine is up, and leaves an assigned one', async () => {
      insertMachine(database.db, 'm-1', 'do-a', 'd-1', 'creating')
      await pairs.attach('m-1')
      assert.deepEqual(a.ipCalls, [])
      pairs.hold(
        'm-1',
        request(),
        provider('digitalocean', 'do-a'),
        offer('nyc3'),
        lease,
      )
      await pairs.attach('m-1')
      assert.deepEqual(a.ipCalls, [
        'read 203.0.113.10',
        'assign 203.0.113.10 d-1',
      ])
      assert.equal(states()['pair-1.example.com'], 'assigned')
      assert.deepEqual(audit().slice(-1), [
        'addressPair.claim pair-1.example.com m-1',
      ])
      assert.equal(
        (
          database.db
            .prepare("SELECT via FROM audit WHERE action='addressPair.claim'")
            .get() as { via: string }
        ).via,
        'master create',
      )
      await pairs.attach('m-1')
      assert.equal(a.ipCalls.length, 2)
    })

    it('throws why it could not assign: outside Mason (the row closed), a provider error (the row kept for the destroy), no droplet', async () => {
      insertMachine(database.db, 'm-1', 'do-a', 'd-1', 'creating')
      insertMachine(database.db, 'm-2', 'do-a', 'd-2', 'creating')
      insertMachine(database.db, 'm-3', 'do-a', 'd-3', 'creating')
      database.db
        .prepare("UPDATE test_machines SET provider_id=NULL WHERE id='m-3'")
        .run()
      pairs.hold(
        'm-1',
        request(),
        provider('digitalocean', 'do-a'),
        offer('nyc3'),
        lease,
      )
      a.assignOutside('203.0.113.10', '999')
      await assert.rejects(
        pairs.attach('m-1'),
        /Address pair pair-1.example.com is assigned outside Mason/,
      )
      assert.equal(pairs.claimOf('m-1'), undefined)
      assert.equal(states()['pair-1.example.com'], 'outside')
      pairs.hold(
        'm-2',
        request(),
        provider('digitalocean', 'do-a'),
        offer('sfo3'),
        lease,
      )
      a.assignReservedIp = async (): Promise<never> => {
        throw new ProviderError('DigitalOcean: 422 nope', 'other')
      }
      await assert.rejects(pairs.attach('m-2'), /DigitalOcean: 422 nope/)
      assert.equal(pairs.claimOf('m-2')?.state, 'pending')
      pairs.clearFinding('pair-1.example.com')
      a.unassignOutside('203.0.113.10')
      pairs.hold(
        'm-3',
        request(),
        provider('digitalocean', 'do-a'),
        offer('nyc3'),
        lease,
      )
      await assert.rejects(
        pairs.attach('m-3'),
        /test machine m-3 has no droplet to assign pair-1.example.com to/,
      )
    })
  })

  describe('on destroy', () => {
    const lease: Actor = { role: 'manager', label: 'key:k1' }
    let machines: EventEmitter
    beforeEach(async () => {
      await pairs.import(manager, {
        names: ['pair-1.example.com', 'pair-2.example.com'],
      })
      machines = new EventEmitter()
      pairs.listen(machines)
    })
    const settled = async (): Promise<void> => {
      const end = Date.now() + 5000
      while (
        database.db
          .prepare(
            "SELECT 1 FROM address_assignments WHERE state IN ('pending','assigned')",
          )
          .get() != null
      ) {
        if (Date.now() > end) throw new Error('the release never came')
        await delay(5)
      }
    }

    it('names each release by the machine’s reason', () => {
      assert.equal(releaseVia(null), 'destroy')
      assert.equal(releaseVia('ttl'), 'ttl')
      assert.equal(releaseVia('ttl later'), 'destroy')
      assert.equal(releaseVia('stuck: no SSH'), 'stuck')
      assert.equal(releaseVia('create-failed: 422'), 'create-failed')
      assert.equal(releaseVia('host-key-mismatch'), 'host-key-mismatch')
      assert.equal(releaseVia('the init script exited 1'), 'destroy')
    })

    it('unassigns an assigned pair and closes a held one, with the word the reason gives, without holding the teardown', async () => {
      for (const [id, reason] of [
        ['m-ttl', 'ttl'],
        ['m-stuck', 'stuck: the machine never answered over SSH'],
        ['m-key', 'host-key-mismatch'],
        ['m-failed', 'create-failed: DigitalOcean: 422'],
        ['m-init', 'the init script exited 1'],
        ['m-plain', null],
      ] as const) {
        insertMachine(database.db, id, 'do-a', `d-${id}`)
        await pairs.claim(lease, id, 'pair-1.example.com')
        database.db
          .prepare(
            "UPDATE test_machines SET state='destroying', reason=? WHERE id=?",
          )
          .run(reason, id)
        a.ipCalls.length = 0
        const release = a.holdIp('unassign')
        machines.emit('destroying', id)
        // The teardown goes on while the unassign is in flight.
        await delay(10)
        assert.equal(pairs.claimOf(id)?.state, 'assigned')
        release()
        await settled()
        assert.deepEqual(a.ipCalls, [
          'read 203.0.113.10',
          'unassign 203.0.113.10',
        ])
        const row = database.db
          .prepare(
            'SELECT state, release_via FROM address_assignments WHERE machine=?',
          )
          .get(id) as { state: string; release_via: string }
        assert.deepEqual(
          { ...row },
          {
            state: 'released',
            release_via: releaseVia(reason),
          },
        )
        assert.deepEqual(
          {
            ...(database.db
              .prepare(
                "SELECT via, target FROM audit WHERE action='addressPair.release' ORDER BY id DESC LIMIT 1",
              )
              .get() as object),
          },
          {
            via: `master ${releaseVia(reason)}`,
            target: `pair-1.example.com ${id}`,
          },
        )
      }
      // A held pair is closed without asking DigitalOcean.
      insertMachine(database.db, 'm-held', 'do-a', 'd-held', 'creating')
      insertClaim(
        database.db,
        'pair-2.example.com',
        '203.0.113.11',
        'do-a',
        'm-held',
        'pending',
      )
      a.ipCalls.length = 0
      machines.emit('destroying', 'm-held')
      await settled()
      assert.deepEqual(a.ipCalls, [])
      // A machine with no pair is not looked at again.
      machines.emit('destroying', 'm-none')
      await pairs.stop()
    })

    it('leaves an IP moved to another droplet, foreign or another Mason machine’s, where it is and closes the claim', async () => {
      insertMachine(database.db, 'm-1', 'do-a', 'd-1')
      insertMachine(database.db, 'm-2', 'do-a', 'd-2')
      insertMachine(database.db, 'm-3', 'do-a', 'd-3')
      await pairs.claim(lease, 'm-1', 'pair-1.example.com')
      await pairs.claim(lease, 'm-3', 'pair-2.example.com')
      a.assignOutside('203.0.113.10', 'd-2')
      a.assignOutside('203.0.113.11', '999')
      database.db
        .prepare(
          "UPDATE test_machines SET state='destroying' WHERE id IN ('m-1','m-3')",
        )
        .run()
      a.ipCalls.length = 0
      machines.emit('destroying', 'm-1')
      machines.emit('destroying', 'm-3')
      await settled()
      assert.deepEqual(a.ipCalls.sort(), [
        'read 203.0.113.10',
        'read 203.0.113.11',
      ])
      assert.equal(a.reservedIpList.get('203.0.113.10')!.dropletId, 'd-2')
      assert.equal(a.reservedIpList.get('203.0.113.11')!.dropletId, '999')
    })

    it('releases the row even when the unassign fails', async () => {
      const lines: string[] = []
      pairs = new AddressPairs({
        database,
        settings,
        accounts: (): CloudAccount[] => accounts,
        providerOf: (id): CloudProvider | undefined =>
          id === 'do-a' ? a : undefined,
        log: (line): number => lines.push(line),
      })
      machines = new EventEmitter()
      pairs.listen(machines)
      insertMachine(database.db, 'm-1', 'do-a', 'd-1')
      await pairs.claim(lease, 'm-1', undefined)
      a.unassignReservedIp = async (): Promise<never> => {
        throw new ProviderError('DigitalOcean: 503 down', 'unavailable')
      }
      machines.emit('destroying', 'm-1')
      await settled()
      assert.deepEqual(lines, [
        'Address pair pair-1.example.com could not be unassigned from test machine m-1; DigitalOcean drops it with the droplet: DigitalOcean: 503 down',
      ])
      assert.equal(states()['pair-1.example.com'], 'free')
    })

    it('lets a claim take a pair at once from a machine being torn down that DigitalOcean still has it on', async () => {
      insertMachine(database.db, 'm-1', 'do-a', 'd-1')
      insertMachine(database.db, 'm-2', 'do-a', 'd-2')
      await pairs.claim(lease, 'm-1', 'pair-1.example.com')
      const unassign = a.unassignReservedIp.bind(a)
      // An unassign while the droplet is being deleted fails.
      a.unassignReservedIp = async (): Promise<never> => {
        throw new ProviderError('DigitalOcean unassign failed', 'other')
      }
      database.db
        .prepare("UPDATE test_machines SET state='destroying' WHERE id='m-1'")
        .run()
      machines.emit('destroying', 'm-1')
      await settled()
      assert.equal(states()['pair-1.example.com'], 'free')
      assert.equal(a.reservedIpList.get('203.0.113.10')!.dropletId, 'd-1')
      a.ipCalls.length = 0
      await pairs.claim(lease, 'm-2', 'pair-1.example.com')
      assert.deepEqual(a.ipCalls, [
        'read 203.0.113.10',
        'assign 203.0.113.10 d-2',
      ])
      assert.equal(states()['pair-1.example.com'], 'assigned')
      assert.equal(pairs.claimOf('m-2')?.state, 'assigned')
      assert.deepEqual(
        rows().map((row) => (row as { state: string }).state),
        ['released', 'assigned'],
      )
      // Once destroyed, the same.
      a.unassignReservedIp = unassign
      await pairs.release(lease, 'm-2')
      database.db
        .prepare("UPDATE test_machines SET state='destroyed' WHERE id='m-1'")
        .run()
      a.assignOutside('203.0.113.10', 'd-1')
      await pairs.claim(lease, 'm-2', undefined)
      assert.equal(a.reservedIpList.get('203.0.113.10')!.dropletId, 'd-2')
      // Another droplet's is outside Mason.
      await pairs.release(lease, 'm-2')
      a.assignOutside('203.0.113.10', '999')
      await assert.rejects(
        pairs.claim(lease, 'm-2', 'pair-1.example.com'),
        refused(
          409,
          'Address pair pair-1.example.com is assigned outside Mason',
        ),
      )
      assert.equal(states()['pair-1.example.com'], 'outside')
    })
  })

  describe('the lock and stop', () => {
    const lease: Actor = { role: 'manager', label: 'key:k1' }
    beforeEach(async () => {
      await pairs.import(manager, { names: ['pair-1.example.com'] })
      insertMachine(database.db, 'm-1', 'do-a', 'd-1')
      insertMachine(database.db, 'm-2', 'do-a', 'd-2')
      await pairs.claim(lease, 'm-1', undefined)
      a.ipCalls.length = 0
    })

    it('makes a claim or a release of a pair wait for a release still unassigning it', async () => {
      const unassign = a.holdIp('unassign')
      const releasing = pairs.release(lease, 'm-1')
      await delay(5)
      assert.equal(pairs.lockHeld('pair-1.example.com'), true)
      let claimed = false
      const claiming = pairs
        .claim(lease, 'm-2', 'pair-1.example.com')
        .then((answer) => {
          claimed = true
          return answer
        })
      const again = pairs.release(lease, 'm-1')
      await delay(20)
      assert.equal(claimed, false)
      assert.deepEqual(a.ipCalls, [
        'read 203.0.113.10',
        'unassign 203.0.113.10',
      ])
      unassign()
      assert.deepEqual(await releasing, { released: 'pair-1.example.com' })
      assert.equal((await claiming).machine, 'm-2')
      await assert.rejects(
        again,
        refused(404, 'Machine m-1 has no address pair'),
      )
      assert.deepEqual(a.ipCalls, [
        'read 203.0.113.10',
        'unassign 203.0.113.10',
        'read 203.0.113.10',
        'assign 203.0.113.10 d-2',
      ])
      assert.equal(pairs.lockHeld('pair-1.example.com'), false)
    })

    it('awaits a destroy’s unassign in flight, writes nothing after, and refuses work offered after', async () => {
      const lines: string[] = []
      pairs = new AddressPairs({
        database,
        settings,
        accounts: (): CloudAccount[] => accounts,
        providerOf: (id): CloudProvider | undefined =>
          id === 'do-a' ? a : undefined,
        log: (line): number => lines.push(line),
      })
      const machines = new EventEmitter()
      pairs.listen(machines)
      const unassign = a.holdIp('unassign')
      machines.emit('destroying', 'm-1')
      await delay(5)
      let stopped = false
      const stopping = pairs.stop().then(() => {
        stopped = true
      })
      await delay(20)
      assert.equal(stopped, false)
      unassign()
      await stopping
      assert.equal(pairs.claimOf('m-1'), undefined)
      const written = audit().length
      const count = rows().length
      await assert.rejects(
        pairs.claim(lease, 'm-2', undefined),
        refused(503, 'The master is stopping'),
      )
      await assert.rejects(
        pairs.release(lease, 'm-1'),
        refused(503, 'The master is stopping'),
      )
      insertClaim(
        database.db,
        'pair-1.example.com',
        '203.0.113.10',
        'do-a',
        'm-2',
        'pending',
      )
      await assert.rejects(
        pairs.attach('m-2'),
        refused(503, 'The master is stopping'),
      )
      machines.emit('destroying', 'm-2')
      await delay(10)
      assert.equal(audit().length, written)
      assert.equal(rows().length, count + 1)
      assert.deepEqual(lines, [
        'The address pair of test machine m-2 was not released: The master is stopping',
      ])
      assert.equal(pairs.claimOf('m-2')?.state, 'pending')
    })
  })
})
