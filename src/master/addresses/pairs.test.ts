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
import {
  ProviderError,
  type CloudProvider,
  type ReservedIp,
} from '../cloud/digitalocean.js'
import { MasterDatabase } from '../database.js'
import { Forbidden, localOperator, type Actor } from '../roles.js'
import { Settings } from '../settings.js'
import { MachineRefusal, type MachineRequest } from '../machines/machines.js'
import type { MachineProvider, PlatformOffer } from '../machines/providers.js'
import { Reaper } from '../machines/reaper.js'
import {
  AddressPairs,
  AddressRefusal,
  DNS_CHECK_MS,
  RECONCILE_MS,
  releaseVia,
  type AddressReapItem,
} from './pairs.js'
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
    const file = new DatabaseSync(path.join(dir, 'master.sqlite'))
    // Hundreds of commits a test: none waits for the disk.
    file.exec('PRAGMA synchronous=OFF')
    database = new MasterDatabase(file, () => clock)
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
          "www.example.com is not an A record of a reserved IP or of a Proxmox host's public address in do-a",
        ),
      )
      await assert.rejects(
        pairs.import(manager, { names: ['twice.example.com'] }),
        refused(
          422,
          "twice.example.com is not an A record of a reserved IP or of a Proxmox host's public address in do-a",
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
          "pair-2.example.com is not an A record of a reserved IP or of a Proxmox host's public address in do-a",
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

    it('leaves an IP moved off the machine’s droplet where it is, closes the claim, and the next pass marks it outside', async () => {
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
      await pairs.reconcile()
      assert.equal(states()['pair-1.example.com'], 'outside')
      assert.equal(a.reservedIpList.get('203.0.113.10')!.dropletId, '999')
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

    it('refuses a named pair in another region than the request’s, naming its region', () => {
      // pair-3 is in sfo3.
      const same = pairs.filter(
        request({ addressPairName: 'pair-3.example.com', region: 'sfo3' }),
      )!
      assert.equal(
        same.holds(provider('digitalocean', 'do-a'), offer('sfo3')),
        true,
      )
      assert.throws(
        () =>
          pairs.filter(
            request({ addressPairName: 'pair-3.example.com', region: 'nyc3' }),
          ),
        machineRefused('Address pair pair-3.example.com is in sfo3, not nyc3'),
      )
      // Without a name the region is resolution's to apply: the filter is unchanged.
      const any = pairs.filter(request({ region: 'nyc3' }))!
      assert.equal(
        any.holds(provider('digitalocean', 'do-a'), offer('sfo3')),
        true,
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

    it('U13 detach takes an assigned pair off the old droplet and back to pending, audited and no edit; a pending claim or none is left alone', async () => {
      insertMachine(database.db, 'm-1', 'do-a', 'd-1', 'creating')
      // No claim: nothing is asked.
      await pairs.detach('m-1')
      pairs.hold(
        'm-1',
        request(),
        provider('digitalocean', 'do-a'),
        offer('nyc3'),
        lease,
      )
      // A pending claim stays pending, with nothing asked.
      await pairs.detach('m-1')
      assert.deepEqual(a.ipCalls, [])
      assert.equal(pairs.claimOf('m-1')?.state, 'pending')
      await pairs.attach('m-1')
      a.ipCalls.length = 0
      const before = edits
      await pairs.detach('m-1')
      assert.deepEqual(a.ipCalls, [
        'read 203.0.113.10',
        'unassign 203.0.113.10',
      ])
      assert.equal(a.reservedIpList.get('203.0.113.10')?.dropletId, undefined)
      const claim = pairs.claimOf('m-1')!
      assert.deepEqual(
        [claim.state, claim.droplet, claim.assigned_at],
        ['pending', null, null],
      )
      assert.deepEqual(audit().slice(-1), [
        'addressPair.detach pair-1.example.com m-1',
      ])
      assert.equal(edits, before)
      // The new droplet takes it.
      database.db
        .prepare("UPDATE test_machines SET provider_id='d-2' WHERE id='m-1'")
        .run()
      await pairs.attach('m-1')
      assert.deepEqual(a.ipCalls.slice(-2), [
        'read 203.0.113.10',
        'assign 203.0.113.10 d-2',
      ])
      assert.equal(pairs.claimOf('m-1')?.droplet, 'd-2')
    })

    it('U13 a detach whose unassign fails throws and leaves the claim assigned', async () => {
      insertMachine(database.db, 'm-1', 'do-a', 'd-1', 'creating')
      pairs.hold(
        'm-1',
        request(),
        provider('digitalocean', 'do-a'),
        offer('nyc3'),
        lease,
      )
      await pairs.attach('m-1')
      a.unassignReservedIp = async (): Promise<never> => {
        throw new ProviderError('DigitalOcean: 500 down', 'unavailable')
      }
      await assert.rejects(pairs.detach('m-1'), /DigitalOcean: 500 down/)
      assert.equal(pairs.claimOf('m-1')?.state, 'assigned')
      assert.equal(pairs.claimOf('m-1')?.droplet, 'd-1')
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
      await pairs.reconcile()
      assert.equal(pairs.claimOf('m-2')?.name, 'pair-1.example.com')
      assert.equal(states()['pair-2.example.com'], 'outside')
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

    it('does not move a pair off a machine held for a snapshot or a restore: the machine is alive', async () => {
      insertMachine(database.db, 'm-1', 'do-a', 'd-1')
      insertMachine(database.db, 'm-2', 'do-a', 'd-2')
      for (const held of ['snapshotting', 'restoring']) {
        database.db
          .prepare('UPDATE test_machines SET state=? WHERE id=?')
          .run(held, 'm-1')
        a.assignOutside('203.0.113.10', 'd-1')
        a.ipCalls.length = 0
        await assert.rejects(
          pairs.claim(lease, 'm-2', 'pair-1.example.com'),
          refused(
            409,
            'Address pair pair-1.example.com is assigned outside Mason',
          ),
        )
        // Read, never assigned elsewhere: the held machine keeps its IP.
        assert.deepEqual(a.ipCalls, ['read 203.0.113.10'], held)
        assert.equal(a.reservedIpList.get('203.0.113.10')!.dropletId, 'd-1')
        assert.equal(states()['pair-1.example.com'], 'outside', held)
        delete a.reservedIpList.get('203.0.113.10')!.dropletId
        await pairs.reconcile()
        assert.equal(states()['pair-1.example.com'], 'free', held)
      }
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

  describe('reconciliation', () => {
    const lease: Actor = { role: 'manager', label: 'key:k1' }
    let lines: string[]
    /** A pool whose log lines are kept: do-a's pair-1, pair-2 (nyc3) and pair-3 (sfo3). */
    beforeEach(async () => {
      lines = []
      pairs = new AddressPairs({
        database,
        settings,
        accounts: (): CloudAccount[] => accounts,
        providerOf: (id): CloudProvider | undefined =>
          id === 'do-a' ? a : undefined,
        log: (line): number => lines.push(line),
      })
      await pairs.import(manager, {
        names: [
          'pair-1.example.com',
          'pair-2.example.com',
          'pair-3.example.com',
        ],
      })
      insertMachine(database.db, 'm-1', 'do-a', 'd-1')
      insertMachine(database.db, 'm-2', 'do-a', 'd-2')
    })
    /** The pool's audit rows with who wrote them. */
    const audits = (): string[] =>
      (
        database.db
          .prepare(
            "SELECT action,target,via FROM audit WHERE action LIKE 'addressPair.%' AND action<>'addressPair.import' ORDER BY id",
          )
          .all() as Array<{ action: string; target: string; via: string }>
      ).map((row) => `${row.action} ${row.target} by ${row.via}`)
    const later = async (): Promise<void> => {
      clock += RECONCILE_MS
      await pairs.reconcile()
    }

    it('settles and checks the other pairs when one fails, and checks the A records again the next pass', async () => {
      const recordId = pairs
        .pool()
        .find((pair) => pair.name === 'pair-2.example.com')!.recordId
      a.setRecord('example.com', recordId, '198.51.100.9')
      const update = a.updateDnsRecord.bind(a)
      a.updateDnsRecord = async (): Promise<never> => {
        a.updateDnsRecord = update
        throw new Error('the DNS write broke')
      }
      const third = pairs
        .pool()
        .find((pair) => pair.name === 'pair-3.example.com')!.recordId
      a.setRecord('example.com', third, '198.51.100.8')
      const records = a.dnsRecords.bind(a)
      a.dnsRecords = async (
        domain: string,
        fqdn: string,
      ): Promise<Array<{ id: string; data: string }>> => {
        if (fqdn !== 'pair-3.example.com') return await records(domain, fqdn)
        a.dnsRecords = records
        throw new ProviderError('DigitalOcean: 429 slow down', 'rate')
      }
      a.assignOutside('203.0.113.10', '998')
      a.assignOutside('203.0.113.11', '999')
      const read = a.reservedIp.bind(a)
      a.reservedIp = async (ip): Promise<ReservedIp | undefined> => {
        if (ip === '203.0.113.10')
          throw new ProviderError('DigitalOcean: 503 down', 'unavailable')
        return await read(ip)
      }
      await later()
      assert.deepEqual(states(), {
        'pair-1.example.com': 'free',
        'pair-2.example.com': 'outside',
        'pair-3.example.com': 'free',
      })
      assert.deepEqual(a.records('example.com', 'pair-2.example.com'), [
        { id: recordId, data: '198.51.100.9' },
      ])
      assert.deepEqual(a.records('example.com', 'pair-3.example.com'), [
        { id: third, data: '198.51.100.8' },
      ])
      // Within ten minutes, as the check did not finish: a failed write and
      // a failed read alike.
      await later()
      assert.deepEqual(a.records('example.com', 'pair-2.example.com'), [
        { id: recordId, data: '203.0.113.11' },
      ])
      assert.deepEqual(a.records('example.com', 'pair-3.example.com'), [
        { id: third, data: '203.0.113.12' },
      ])
      assert.deepEqual(lines, [
        'Address pair pair-1.example.com could not be reconciled; it keeps its state: DigitalOcean: 503 down',
        'The A record of address pair pair-2.example.com could not be checked: the DNS write broke',
        'The A record of address pair pair-3.example.com could not be checked: DigitalOcean: 429 slow down',
        'The A record of address pair pair-2.example.com held 198.51.100.9; it is put back to 203.0.113.11',
        'The A record of address pair pair-3.example.com held 198.51.100.8; it is put back to 203.0.113.12',
      ])
      a.reservedIp = read
      await later()
      assert.equal(states()['pair-1.example.com'], 'outside')
    })

    it('leaves a pair removed while its live read is in flight alone', async () => {
      a.assignOutside('203.0.113.10', 'd-2')
      const read = a.reservedIp.bind(a)
      let release!: () => void
      const reading = new Promise<void>((resolve) => {
        a.reservedIp = async (ip): Promise<ReservedIp | undefined> => {
          resolve()
          await new Promise<void>((done) => (release = done))
          return await read(ip)
        }
      })
      clock += RECONCILE_MS
      const pass = pairs.reconcile()
      await reading
      pairs.remove(manager, 'pair-1.example.com')
      release()
      await pass
      assert.equal(pairs.claimOf('m-2'), undefined)
      assert.deepEqual(rows(), [])
      assert.deepEqual(lines, [])
    })

    it('releases a claim whose IP was unassigned outside, and records an outside assign to a Mason machine', async () => {
      await pairs.claim(lease, 'm-1', 'pair-1.example.com')
      a.unassignOutside('203.0.113.10')
      await later()
      assert.equal(states()['pair-1.example.com'], 'free')
      assert.equal(pairs.claimOf('m-1'), undefined)
      a.assignOutside('203.0.113.10', 'd-2')
      await later()
      assert.deepEqual(
        pairs
          .list(false)
          .pairs.find((pair) => pair.name === 'pair-1.example.com'),
        {
          name: 'pair-1.example.com',
          ip: '203.0.113.10',
          account: 'do-a',
          region: 'nyc3',
          state: 'assigned',
          machine: 'm-2',
          assignedAt: clock,
        },
      )
      assert.deepEqual(rows(), [
        {
          name: 'pair-1.example.com',
          machine: 'm-1',
          droplet: 'd-1',
          state: 'released',
          via: 'request',
          release_via: 'outside',
        },
        {
          name: 'pair-1.example.com',
          machine: 'm-2',
          droplet: 'd-2',
          state: 'assigned',
          via: 'reconcile',
          release_via: null,
        },
      ])
      assert.deepEqual(audits(), [
        'addressPair.claim pair-1.example.com m-1 by key:k1',
        'addressPair.release pair-1.example.com m-1 by master reconcile',
        'addressPair.claim pair-1.example.com m-2 by master reconcile',
      ])
      assert.deepEqual(lines, [])
    })

    it('marks an IP on a foreign droplet outside, never touches it, and closes the span when it is unassigned', async () => {
      a.assignOutside('203.0.113.10', '999')
      await pairs.reconcile()
      assert.equal(states()['pair-1.example.com'], 'outside')
      await assert.rejects(
        pairs.claim(lease, 'm-1', 'pair-1.example.com'),
        refused(409, 'Address pair pair-1.example.com is outside'),
      )
      await assert.rejects(
        pairs.release(lease, 'm-1'),
        refused(404, 'Machine m-1 has no address pair'),
      )
      const source = pairs.reapSource()
      assert.deepEqual(await source.due(clock), [])
      clock += RECONCILE_MS
      const due = await source.due(clock)
      assert.deepEqual(due, [{ kind: 'reconcile' }])
      await source.reap(due[0]!)
      await pairs.reaped()
      assert.equal(states()['pair-1.example.com'], 'outside')
      assert.deepEqual(
        a.ipCalls.filter((call) => !call.startsWith('read')),
        [],
      )
      a.unassignOutside('203.0.113.10')
      await later()
      assert.equal(states()['pair-1.example.com'], 'free')
      assert.deepEqual(rows(), [
        {
          name: 'pair-1.example.com',
          machine: null,
          droplet: '999',
          state: 'released',
          via: 'reconcile',
          release_via: 'reconcile',
        },
      ])
      assert.deepEqual(audits(), [])
    })

    it('leaves a second pool IP on a machine that holds a pair where it is, marked outside, and goes on with the others', async () => {
      await pairs.claim(lease, 'm-1', 'pair-1.example.com')
      a.assignOutside('203.0.113.11', 'd-1')
      a.assignOutside('203.0.113.12', 'd-2')
      await later()
      await later()
      assert.deepEqual(states(), {
        'pair-1.example.com': 'assigned',
        'pair-2.example.com': 'outside',
        'pair-3.example.com': 'assigned',
      })
      assert.deepEqual(
        rows().filter(
          (row) => (row as { name: string }).name === 'pair-2.example.com',
        ),
        [
          {
            name: 'pair-2.example.com',
            machine: null,
            droplet: 'd-1',
            state: 'outside',
            via: 'reconcile',
            release_via: null,
          },
        ],
      )
      assert.equal(pairs.claimOf('m-2')?.name, 'pair-3.example.com')
      assert.deepEqual(lines, [
        'Address pair pair-2.example.com is on test machine m-1, which holds another pair; it is left there and marked outside',
      ])
    })

    it('takes a pair marked outside on a live Mason machine up as its claim once that machine holds no other', async () => {
      // A claim refused because the IP is on m-2, which holds no pair.
      insertMachine(database.db, 'm-3', 'do-a', 'd-3')
      a.assignOutside('203.0.113.10', 'd-2')
      await assert.rejects(
        pairs.claim(lease, 'm-3', 'pair-1.example.com'),
        refused(
          409,
          'Address pair pair-1.example.com is assigned outside Mason',
        ),
      )
      assert.equal(states()['pair-1.example.com'], 'outside')
      await later()
      assert.equal(states()['pair-1.example.com'], 'assigned')
      assert.equal(pairs.claimOf('m-2')?.name, 'pair-1.example.com')
      // A second pair on m-2 stays outside until m-2 lets the first go.
      a.assignOutside('203.0.113.11', 'd-2')
      await later()
      assert.equal(states()['pair-2.example.com'], 'outside')
      await pairs.release(lease, 'm-2')
      await later()
      assert.equal(states()['pair-1.example.com'], 'free')
      assert.equal(states()['pair-2.example.com'], 'assigned')
      assert.equal(pairs.claimOf('m-2')?.name, 'pair-2.example.com')
    })

    it('leaves a pending claim of a machine still creating to attach', async () => {
      insertMachine(database.db, 'm-c', 'do-a', 'd-c', 'creating')
      insertClaim(
        database.db,
        'pair-1.example.com',
        '203.0.113.10',
        'do-a',
        'm-c',
        'pending',
      )
      await pairs.reconcile()
      assert.equal(pairs.claimOf('m-c')?.state, 'pending')
      assert.deepEqual(a.ipCalls, [])
    })

    it('marks a deleted reserved IP invalid with a gone span, closed when it is back or when the pair is removed', async () => {
      a.removeReservedIp('203.0.113.10')
      await pairs.reconcile()
      const gone = {
        name: 'pair-1.example.com',
        ip: '203.0.113.10',
        account: 'do-a',
        region: 'nyc3',
        state: 'invalid',
        reason: 'the reserved IP 203.0.113.10 is gone',
      }
      assert.deepEqual(pairs.list(false).pairs[0], gone)
      assert.equal(pairs.usableRegions('do-a').has('nyc3'), true)
      await later()
      // A restarted master reads the gone span as invalid, and the next pass keeps it.
      pairs = new AddressPairs({
        database,
        settings,
        accounts: (): CloudAccount[] => accounts,
        providerOf: (id): CloudProvider | undefined =>
          id === 'do-a' ? a : undefined,
      })
      assert.deepEqual(pairs.list(false).pairs[0], gone)
      await pairs.reconcile()
      assert.deepEqual(pairs.list(false).pairs[0], gone)
      assert.equal(
        rows().filter((row) => (row as { state: string }).state === 'gone')
          .length,
        1,
      )
      a.addReservedIp('203.0.113.10', 'nyc3')
      await later()
      assert.equal(states()['pair-1.example.com'], 'free')
      // Back on a foreign droplet: the gone span closes before the outside one opens.
      a.removeReservedIp('203.0.113.10')
      await later()
      a.addReservedIp('203.0.113.10', 'nyc3')
      a.assignOutside('203.0.113.10', '999')
      await later()
      assert.equal(states()['pair-1.example.com'], 'outside')
      a.removeReservedIp('203.0.113.10')
      await later()
      assert.equal(states()['pair-1.example.com'], 'invalid')
      pairs.remove(manager, 'pair-1.example.com')
      assert.deepEqual(
        rows().map((row) => {
          const { state, droplet, release_via } = row as Record<string, unknown>
          return `${String(state)} ${String(droplet)} ${String(release_via)}`
        }),
        [
          'released null reconcile',
          'released null reconcile',
          'released 999 reconcile',
          'released null removed',
        ],
      )
    })

    it('keeps the last states when an account cannot be read, and logs it once', async () => {
      a.assignOutside('203.0.113.10', '999')
      await pairs.reconcile()
      a.reservedIps = async (): Promise<never> => {
        throw new ProviderError('DigitalOcean is unavailable', 'unavailable')
      }
      a.unassignOutside('203.0.113.10')
      await later()
      await later()
      assert.equal(states()['pair-1.example.com'], 'outside')
      assert.deepEqual(lines, [
        'The reserved IPs of do-a could not be read; its address pairs keep their states: DigitalOcean is unavailable',
      ])
      delete (a as Partial<FakeCloud>).reservedIps
      await later()
      assert.equal(states()['pair-1.example.com'], 'free')
      assert.equal(lines.length, 1)
    })

    it('settles at start before ready() answers, checks the A records after, and runs on the tick at most once a minute, never beside the start pass', async () => {
      a.assignOutside('203.0.113.10', '999')
      const hold = a.holdIp('reservedIps')
      pairs.start()
      let ready = false
      const waiting = pairs.ready().then(() => {
        ready = true
      })
      await delay(10)
      assert.equal(ready, false)
      hold()
      await waiting
      assert.equal(states()['pair-1.example.com'], 'outside')
      const source = pairs.reapSource()
      assert.equal(source.kind, 'addressPairs')
      assert.deepEqual(await source.due(clock + RECONCILE_MS - 1), [])
      assert.deepEqual(await source.due(clock + RECONCILE_MS), [
        { kind: 'reconcile' },
      ])
      await pairs.reaped()
      // A start pass held past a minute: a tick starts no second pass.
      let listings = 0
      const list = a.reservedIps.bind(a)
      a.reservedIps = async (): Promise<ReservedIp[]> => {
        listings++
        return await list()
      }
      const again = a.holdIp('reservedIps')
      pairs.start()
      clock += RECONCILE_MS
      const due = await source.due(clock)
      assert.deepEqual(due, [{ kind: 'reconcile' }])
      for (const item of due) await source.reap(item)
      again()
      await pairs.ready()
      await pairs.reaped()
      assert.equal(listings, 1)
      // ready() waits for the settling only, not for the A-record checks.
      clock += DNS_CHECK_MS
      let open!: () => void
      const gate = new Promise<void>((resolve) => (open = resolve))
      const records = a.dnsRecords.bind(a)
      a.dnsRecords = async (
        domain: string,
        fqdn: string,
      ): Promise<Array<{ id: string; data: string }>> => {
        await gate
        return await records(domain, fqdn)
      }
      pairs.start()
      await pairs.ready()
      open()
      await pairs.reaped()
      a.dnsRecords = records
      // A pool whose start pass fails still answers.
      const failing = new AddressPairs({
        database,
        settings,
        accounts: (): CloudAccount[] => accounts,
        providerOf: (): never => {
          throw new Error('no provider')
        },
        log: (line): number => lines.push(line),
      })
      assert.deepEqual(await failing.reapSource().due(clock), [
        { kind: 'reconcile' },
      ])
      failing.start()
      await failing.ready()
      await failing.reaped()
      assert.deepEqual(lines, [
        'The address pairs could not be reconciled at start: no provider',
      ])
    })

    it('skips a pair whose release is still unassigning: the request closes the row', async () => {
      await pairs.claim(lease, 'm-1', 'pair-1.example.com')
      const unassign = a.holdIp('unassign')
      const releasing = pairs.release(lease, 'm-1')
      await delay(5)
      a.unassignOutside('203.0.113.10')
      await later()
      assert.equal(pairs.claimOf('m-1')?.state, 'assigned')
      unassign()
      await releasing
      assert.deepEqual(
        rows().map((row) => (row as { release_via: string }).release_via),
        ['request'],
      )
      assert.deepEqual(audits(), [
        'addressPair.claim pair-1.example.com m-1 by key:k1',
        'addressPair.release pair-1.example.com m-1 by key:k1',
      ])
    })

    it('marks nothing outside for an IP still on the droplet of a machine being torn down', async () => {
      await pairs.claim(lease, 'm-1', 'pair-1.example.com')
      await pairs.claim(lease, 'm-2', 'pair-2.example.com')
      for (const [id, state] of [
        ['m-1', 'destroying'],
        ['m-2', 'destroyed'],
      ] as const) {
        database.db
          .prepare('UPDATE test_machines SET state=? WHERE id=?')
          .run(state, id)
        database.db
          .prepare(
            "UPDATE address_assignments SET state='released', release_via='destroy', released_at=? WHERE machine=?",
          )
          .run(clock, id)
      }
      a.ipCalls.length = 0
      await later()
      assert.equal(states()['pair-1.example.com'], 'free')
      assert.equal(states()['pair-2.example.com'], 'free')
      assert.equal(rows().length, 2)
      assert.deepEqual(a.ipCalls, [])
    })

    it('judges a claim or release that finished after the account read by a live read', async () => {
      // A claim: the read showed the IP unassigned.
      let hold = a.holdIp('reservedIps')
      let pass = later()
      await pairs.claim(lease, 'm-1', 'pair-1.example.com')
      a.ipCalls.length = 0
      hold()
      await pass
      assert.equal(states()['pair-1.example.com'], 'assigned')
      assert.deepEqual(a.ipCalls, ['read 203.0.113.10'])
      // A pass that agrees with the rows reads nothing more.
      await later()
      assert.deepEqual(a.ipCalls, ['read 203.0.113.10'])
      // A release: the read showed the IP on m-1's droplet.
      hold = a.holdIp('reservedIps')
      pass = later()
      await pairs.release(lease, 'm-1')
      a.ipCalls.length = 0
      hold()
      await pass
      assert.equal(states()['pair-1.example.com'], 'free')
      assert.deepEqual(a.ipCalls, ['read 203.0.113.10'])
      assert.deepEqual(
        rows().map((row) => (row as { via: string }).via),
        ['request'],
      )
      assert.deepEqual(audits(), [
        'addressPair.claim pair-1.example.com m-1 by key:k1',
        'addressPair.release pair-1.example.com m-1 by key:k1',
      ])
    })

    it('settles a claim the master stopped in the middle of, from where DigitalOcean has the IP', async () => {
      const orphan = (machine: string, name: string, ip: string): void =>
        insertClaim(database.db, name, ip, 'do-a', machine, 'pending')
      // At start: the IP made it to the droplet.
      orphan('m-1', 'pair-1.example.com', '203.0.113.10')
      a.assignOutside('203.0.113.10', 'd-1')
      // At start: it did not.
      orphan('m-2', 'pair-2.example.com', '203.0.113.11')
      pairs.start()
      await pairs.ready()
      assert.equal(states()['pair-1.example.com'], 'assigned')
      assert.equal(states()['pair-2.example.com'], 'free')
      assert.deepEqual(
        rows().map((row) => {
          const { machine, state, release_via } = row as Record<string, unknown>
          return `${String(machine)} ${String(state)} ${String(release_via)}`
        }),
        ['m-1 assigned null', 'm-2 released failed'],
      )
      assert.deepEqual(audits(), [
        'addressPair.claim pair-1.example.com m-1 by master reconcile',
      ])
      assert.deepEqual(lines, [
        'The claim of pair-2.example.com for test machine m-2 never finished; it is closed',
      ])
      await pairs.reaped()
      // On the tick, for an init-failed machine.
      insertMachine(database.db, 'm-f', 'do-a', 'd-f', 'init-failed')
      orphan('m-f', 'pair-2.example.com', '203.0.113.11')
      const source = pairs.reapSource()
      clock += RECONCILE_MS
      const due = await source.due(clock)
      assert.deepEqual(due, [{ kind: 'reconcile' }])
      await source.reap(due[0]!)
      await pairs.reaped()
      assert.equal(pairs.claimOf('m-f'), undefined)
      assert.equal(audits().length, 1)
    })

    it('skips a pending claim whose lock is held: the claim closes it', async () => {
      const assign = a.holdIp('assign')
      const claiming = pairs.claim(lease, 'm-1', 'pair-1.example.com')
      await delay(5)
      assert.equal(pairs.claimOf('m-1')?.state, 'pending')
      await later()
      assert.equal(pairs.claimOf('m-1')?.state, 'pending')
      assign()
      await claiming
      assert.deepEqual(
        rows().map((row) => (row as { state: string }).state),
        ['assigned'],
      )
    })
  })

  describe('the DNS fix', () => {
    let lines: string[]
    beforeEach(async () => {
      lines = []
      pairs = new AddressPairs({
        database,
        settings,
        accounts: (): CloudAccount[] => accounts,
        providerOf: (id): CloudProvider | undefined =>
          id === 'do-a' ? a : undefined,
        log: (line): number => lines.push(line),
      })
      await pairs.import(manager, {
        names: ['pair-1.example.com', 'pair-2.example.com'],
      })
      a.dnsCalls.length = 0
    })
    const record = (): string => pairs.pool()[0]!.recordId
    const writes = (): string[] => a.dnsCalls.filter((call) => call !== 'list')
    const dnsAudits = (): string[] =>
      (
        database.db
          .prepare(
            "SELECT target,via FROM audit WHERE action='addressPair.dnsFix' ORDER BY id",
          )
          .all() as Array<{ target: string; via: string }>
      ).map((row) => `${row.target} by ${row.via}`)

    it('puts a changed record back, audited, without marking an edit', async () => {
      const id = record()
      a.setRecord('example.com', id, '198.51.100.9')
      const before = edits
      await pairs.reconcile()
      assert.deepEqual(writes(), [`update ${id} 203.0.113.10`])
      assert.deepEqual(a.records('example.com', 'pair-1.example.com'), [
        { id, data: '203.0.113.10' },
      ])
      assert.deepEqual(dnsAudits(), ['pair-1.example.com by master reconcile'])
      assert.equal(edits, before)
      assert.equal(states()['pair-1.example.com'], 'free')
      assert.deepEqual(lines, [
        'The A record of address pair pair-1.example.com held 198.51.100.9; it is put back to 203.0.113.10',
      ])
    })

    it('makes a deleted record again with the pair’s label, and stores its id', async () => {
      const id = record()
      a.removeRecord('example.com', id)
      const before = edits
      await pairs.reconcile()
      assert.deepEqual(writes(), ['create pair-1 203.0.113.10'])
      const [made] = a.records('example.com', 'pair-1.example.com')
      assert.equal(made?.data, '203.0.113.10')
      assert.notEqual(made?.id, id)
      assert.equal(record(), made?.id)
      assert.equal(edits, before + 1)
      assert.deepEqual(dnsAudits(), ['pair-1.example.com by master reconcile'])
    })

    it('marks two records, a refused update and a gone zone invalid, and valid again once the record is right', async () => {
      const id = record()
      const extra = a.addRecord('example.com', 'pair-1', '203.0.113.10')
      await pairs.reconcile()
      assert.deepEqual(
        pairs.list(false).pairs[0]?.reason,
        'pair-1.example.com has 2 A records',
      )
      assert.deepEqual(writes(), [])
      a.removeRecord('example.com', extra)
      a.setRecord('example.com', id, '198.51.100.9')
      a.failDns = 'auth'
      clock += DNS_CHECK_MS
      await pairs.reconcile()
      assert.deepEqual(pairs.list(false).pairs[0], {
        name: 'pair-1.example.com',
        ip: '203.0.113.10',
        account: 'do-a',
        region: 'nyc3',
        state: 'invalid',
        reason:
          'pair-1.example.com could not be put back: DigitalOcean refused the DNS write (auth)',
      })
      assert.equal(pairs.usableRegions('do-a').has('nyc3'), true)
      a.removeRecord('example.com', id)
      a.failDns = 'missing'
      clock += DNS_CHECK_MS
      await pairs.reconcile()
      assert.equal(
        pairs.list(false).pairs[0]?.reason,
        'pair-1.example.com could not be put back: DigitalOcean refused the DNS write (missing)',
      )
      assert.deepEqual(writes(), [])
      assert.deepEqual(dnsAudits(), [])
      // A finding about the record is not one about the IP: a pass that finds the IP unassigned keeps it.
      clock += RECONCILE_MS
      await pairs.reconcile()
      assert.equal(states()['pair-1.example.com'], 'invalid')
      a.failDns = undefined
      a.addRecord('example.com', 'pair-1', '203.0.113.10')
      clock += DNS_CHECK_MS
      await pairs.reconcile()
      assert.equal(states()['pair-1.example.com'], 'free')
      assert.deepEqual(writes(), [])
    })

    it('marks a pair whose records cannot be read for want of access invalid, and leaves any other read failure for the next pass', async () => {
      const read = a.dnsRecords.bind(a)
      a.dnsRecords = async (): Promise<never> => {
        throw new ProviderError('DigitalOcean refused the token', 'auth')
      }
      await pairs.reconcile()
      assert.equal(
        pairs.list(false).pairs[0]?.reason,
        'pair-1.example.com could not be put back: DigitalOcean refused the token',
      )
      pairs.remove(manager, 'pair-1.example.com')
      a.dnsRecords = async (): Promise<never> => {
        throw new ProviderError('DigitalOcean is unavailable', 'unavailable')
      }
      clock += DNS_CHECK_MS
      lines.length = 0
      await pairs.reconcile()
      // The last finding stands until a read works, logged once.
      assert.equal(states()['pair-2.example.com'], 'invalid')
      clock += RECONCILE_MS
      await pairs.reconcile()
      assert.deepEqual(lines, [
        'The A record of address pair pair-2.example.com could not be checked: DigitalOcean is unavailable',
      ])
      a.dnsRecords = read
      clock += RECONCILE_MS
      await pairs.reconcile()
      assert.equal(states()['pair-2.example.com'], 'free')
    })

    it('writes no A record for a pair whose reserved IP is gone, deleted with its record or not', async () => {
      const [first, second] = pairs.pool()
      a.removeReservedIp('203.0.113.10')
      a.removeRecord('example.com', first!.recordId)
      a.removeReservedIp('203.0.113.11')
      a.setRecord('example.com', second!.recordId, '198.51.100.9')
      await pairs.reconcile()
      clock += DNS_CHECK_MS
      await pairs.reconcile()
      assert.deepEqual(writes(), [])
      assert.deepEqual(dnsAudits(), [])
      assert.deepEqual(a.records('example.com', 'pair-1.example.com'), [])
      assert.deepEqual(
        a.records('example.com', 'pair-2.example.com').map((r) => r.data),
        ['198.51.100.9'],
      )
      assert.deepEqual(
        pairs.list(false).pairs.map((pair) => pair.reason),
        [
          'the reserved IP 203.0.113.10 is gone',
          'the reserved IP 203.0.113.11 is gone',
        ],
      )
    })

    it('writes no A record for a pair whose reserved IP is gone on a pass whose account read failed', async () => {
      const [first, second] = pairs.pool()
      await pairs.reconcile()
      a.removeReservedIp('203.0.113.10')
      a.removeRecord('example.com', first!.recordId)
      a.setRecord('example.com', second!.recordId, '198.51.100.9')
      a.reservedIps = async (): Promise<never> => {
        throw new ProviderError('DigitalOcean: 503 down', 'unavailable')
      }
      a.ipCalls.length = 0
      clock += DNS_CHECK_MS
      await pairs.reconcile()
      // Only the write is read for live: the IP still owned is put back.
      assert.deepEqual(writes(), [`update ${second!.recordId} 203.0.113.11`])
      assert.deepEqual(dnsAudits(), ['pair-2.example.com by master reconcile'])
      assert.deepEqual(a.ipCalls, ['read 203.0.113.10', 'read 203.0.113.11'])
      assert.deepEqual(a.records('example.com', 'pair-1.example.com'), [])
    })

    it('reads the records at start and then at most every ten minutes, and nothing else writes DNS', async () => {
      const lists = (): number =>
        a.dnsCalls.filter((call) => call === 'list').length
      await pairs.reconcile()
      assert.equal(lists(), 2)
      clock += RECONCILE_MS
      await pairs.reconcile()
      assert.equal(lists(), 2)
      clock += DNS_CHECK_MS - RECONCILE_MS
      await pairs.reconcile()
      assert.equal(lists(), 4)
      insertMachine(database.db, 'm-1', 'do-a', 'd-1')
      const lease: Actor = { role: 'manager', label: 'key:k1' }
      await pairs.claim(lease, 'm-1', undefined)
      await pairs.release(lease, 'm-1')
      pairs.remove(manager, 'pair-2.example.com')
      assert.deepEqual(writes(), [])
    })
  })

  describe('the reaper’s item', () => {
    const lease: Actor = { role: 'manager', label: 'key:k1' }
    beforeEach(async () => {
      await pairs.import(manager, {
        names: ['pair-1.example.com', 'pair-2.example.com'],
      })
    })

    it('releases a claim whose machine is destroyed or gone with missed, unassigning only an IP still on its droplet', async () => {
      insertMachine(database.db, 'm-1', 'do-a', 'd-1')
      insertMachine(database.db, 'm-2', 'do-a', 'd-2')
      await pairs.claim(lease, 'm-1', 'pair-1.example.com')
      await pairs.claim(lease, 'm-2', 'pair-2.example.com')
      database.db
        .prepare("UPDATE test_machines SET state='destroyed' WHERE id='m-1'")
        .run()
      database.db.prepare("DELETE FROM test_machines WHERE id='m-2'").run()
      a.unassignOutside('203.0.113.11')
      await pairs.reconcile()
      a.ipCalls.length = 0
      const source = pairs.reapSource()
      const due = await source.due(clock)
      assert.deepEqual(due, [
        { kind: 'missed', id: 1 },
        { kind: 'missed', id: 2 },
      ] satisfies AddressReapItem[])
      for (const item of due) await source.reap(item)
      await pairs.reaped()
      assert.deepEqual(a.ipCalls, [
        'read 203.0.113.10',
        'unassign 203.0.113.10',
        'read 203.0.113.11',
      ])
      assert.deepEqual(
        rows().map((row) => (row as { release_via: string }).release_via),
        ['missed', 'missed'],
      )
      assert.deepEqual(audit().slice(-2), [
        'addressPair.release pair-1.example.com m-1',
        'addressPair.release pair-2.example.com m-2',
      ])
      assert.deepEqual(await source.due(clock), [])
      // An item already closed is nothing to do.
      await source.reap({ kind: 'missed', id: 1 })
      await source.reap({ kind: 'missed', id: 99 })
      await pairs.reaped()
      assert.equal(audit().length, 6)
    })

    it('closes a missed claim even when the unassign fails or the account has no provider', async () => {
      const lines: string[] = []
      let provider: CloudProvider | undefined = a
      pairs = new AddressPairs({
        database,
        settings,
        accounts: (): CloudAccount[] => accounts,
        providerOf: (): CloudProvider | undefined => provider,
        log: (line): number => lines.push(line),
      })
      insertMachine(database.db, 'm-1', 'do-a', 'd-1')
      insertMachine(database.db, 'm-2', 'do-a', 'd-2')
      await pairs.claim(lease, 'm-1', 'pair-1.example.com')
      await pairs.claim(lease, 'm-2', 'pair-2.example.com')
      database.db.prepare("UPDATE test_machines SET state='destroyed'").run()
      a.unassignReservedIp = async (): Promise<never> => {
        throw new ProviderError('DigitalOcean unassign failed', 'other')
      }
      const source = pairs.reapSource()
      await source.reap({ kind: 'missed', id: 1 })
      await pairs.reaped()
      provider = undefined
      await source.reap({ kind: 'missed', id: 2 })
      await pairs.reaped()
      assert.deepEqual(
        rows().map((row) => (row as { release_via: string }).release_via),
        ['missed', 'missed'],
      )
      assert.deepEqual(lines, [
        'Address pair pair-1.example.com could not be unassigned from test machine m-1; DigitalOcean drops it with the droplet: DigitalOcean unassign failed',
        'Address pair pair-2.example.com could not be unassigned from test machine m-2; DigitalOcean drops it with the droplet: Account do-a cannot assign reserved IPs',
      ])
      assert.deepEqual(states(), {
        'pair-1.example.com': 'free',
        'pair-2.example.com': 'free',
      })
      assert.deepEqual(
        (await source.due(clock)).filter((item) => item.kind === 'missed'),
        [],
      )
    })

    it('never stops the test machines’ sources when it throws', async () => {
      const ran: string[] = []
      const lines: string[] = []
      const reaper = new Reaper({
        now: (): number => clock,
        log: (line): number => lines.push(line),
      })
      reaper.register({
        kind: 'testMachines ttl',
        due: () => ['ttl'],
        reap: async (item: string): Promise<void> => {
          ran.push(item)
        },
      })
      pairs = new AddressPairs({
        database,
        settings,
        accounts: (): CloudAccount[] => accounts,
        providerOf: (): never => {
          throw new Error('no provider')
        },
        log: (line): number => lines.push(line),
      })
      reaper.register(pairs.reapSource())
      reaper.register({
        kind: 'testMachines teardown',
        due: () => ['teardown'],
        reap: async (item: string): Promise<void> => {
          ran.push(item)
        },
      })
      await reaper.tick()
      await pairs.reaped()
      clock += RECONCILE_MS
      await reaper.tick()
      await pairs.reaped()
      assert.deepEqual(ran, ['ttl', 'teardown', 'ttl', 'teardown'])
      assert.deepEqual(lines, [
        'The address pairs could not be reconciled: no provider',
        'The address pairs could not be reconciled: no provider',
      ])
    })

    it('runs its items apart from the reaper’s tick, each one at a time', async () => {
      const ran: string[] = []
      const reaper = new Reaper({ now: (): number => clock })
      reaper.register(pairs.reapSource())
      reaper.register({
        kind: 'testMachines ttl',
        due: () => ['ttl'],
        reap: async (item: string): Promise<void> => {
          ran.push(item)
        },
      })
      let listings = 0
      const list = a.reservedIps.bind(a)
      a.reservedIps = async (): Promise<ReservedIp[]> => {
        listings++
        return await list()
      }
      // A pass held on its listing does not hold the tick up, and a tick
      // while it runs starts no second one.
      const release = a.holdIp('reservedIps')
      await reaper.tick()
      assert.deepEqual(ran, ['ttl'])
      clock += RECONCILE_MS
      await reaper.tick()
      assert.deepEqual(ran, ['ttl', 'ttl'])
      release()
      await pairs.reaped()
      assert.equal(listings, 1)
      clock += RECONCILE_MS
      await reaper.tick()
      await pairs.reaped()
      assert.equal(listings, 2)
      // A missed claim's unassign held open does not hold the tick up either.
      insertMachine(database.db, 'm-1', 'do-a', 'd-1')
      await pairs.claim(lease, 'm-1', 'pair-1.example.com')
      database.db
        .prepare("UPDATE test_machines SET state='destroyed' WHERE id='m-1'")
        .run()
      const unassign = a.holdIp('unassign')
      await reaper.tick()
      assert.equal(pairs.claimOf('m-1')?.state, 'assigned')
      unassign()
      await pairs.reaped()
      assert.equal(pairs.claimOf('m-1'), undefined)
      await pairs.stop()
      // A stopped pool starts nothing.
      clock += RECONCILE_MS
      await reaper.tick()
      await pairs.reaped()
      assert.equal(listings, 2)
    })
  })

  describe('labels', () => {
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
    const doA = { name: 'digitalocean', account: 'do-a' } as MachineProvider
    const machineRefused =
      (sentence: string) =>
      (error: unknown): boolean => {
        assert(error instanceof MachineRefusal, String(error))
        assert.equal(error.status, 422)
        assert.equal(error.message, sentence)
        return true
      }
    const labelsOf = (): Record<string, string[] | undefined> =>
      Object.fromEntries(pairs.pool().map((pair) => [pair.name, pair.labels]))
    beforeEach(async () => {
      await pairs.import(manager, {
        names: [
          'pair-1.example.com',
          'pair-2.example.com',
          'pair-3.example.com',
        ],
      })
    })

    it('U4.1 replaces and clears a pair’s labels in any state, audited, and answers the pair', () => {
      const before = edits
      assert.deepEqual(
        pairs.setLabels(manager, 'pair-2.example.com', {
          labels: ['slice-a', 'ci:e2e', 'slice-a'],
        }),
        {
          name: 'pair-2.example.com',
          ip: '203.0.113.11',
          account: 'do-a',
          region: 'nyc3',
          state: 'free',
          labels: ['slice-a', 'ci:e2e'],
        },
      )
      assert.equal(edits, before + 1)
      insertClaim(
        database.db,
        'pair-2.example.com',
        '203.0.113.11',
        'do-a',
        'm-1',
        'assigned',
      )
      const held = pairs.setLabels(manager, 'pair-2.example.com', {
        labels: ['slice-b'],
      })
      assert.equal(held.state, 'assigned')
      assert.deepEqual(held.labels, ['slice-b'])
      const cleared = pairs.setLabels(manager, 'pair-2.example.com', {
        labels: [],
      })
      assert.equal(cleared.labels, undefined)
      assert.equal(labelsOf()['pair-2.example.com'], undefined)
      assert.deepEqual(
        audit().filter((row) => row.startsWith('addressPair.labels')),
        [
          'addressPair.labels pair-2.example.com',
          'addressPair.labels pair-2.example.com',
          'addressPair.labels pair-2.example.com',
        ],
      )
    })

    it('U4.1 refuses each bad body with 400 and an unknown pair with 404, writing nothing', () => {
      pairs.setLabels(manager, 'pair-1.example.com', { labels: ['keep'] })
      const shape = 'A labels request is {labels}, a list'
      const bad = (label: string): string =>
        `The label ${label} is 1 to 60 lower-case letters, digits, colons, hyphens or underscores, starting with a letter or digit`
      for (const [body, sentence] of [
        [undefined, shape],
        [null, shape],
        [[], shape],
        [{}, shape],
        [{ labels: 'a' }, shape],
        [{ labels: [], other: 1 }, shape],
        [
          { labels: Array.from({ length: 11 }, (_, i) => `l${i}`) },
          'An address pair has at most 10 labels',
        ],
        [{ labels: ['Upper'] }, bad('Upper')],
        [{ labels: [''] }, bad('')],
        [{ labels: ['-lead'] }, bad('-lead')],
        [{ labels: ['a'.repeat(61)] }, bad('a'.repeat(60))],
        [{ labels: [7] }, bad('7')],
        [{ labels: ['a b'] }, bad('a b')],
      ] as Array<[unknown, string]>)
        assert.throws(
          () => pairs.setLabels(manager, 'pair-1.example.com', body),
          refused(400, sentence),
        )
      assert.doesNotThrow(() =>
        pairs.setLabels(manager, 'pair-1.example.com', {
          labels: Array.from({ length: 10 }, (_, i) => `l${i}`),
        }),
      )
      pairs.setLabels(manager, 'pair-1.example.com', { labels: ['keep'] })
      assert.throws(
        () => pairs.setLabels(manager, 'nope.example.com', { labels: ['a'] }),
        refused(404, 'No address pair nope.example.com'),
      )
      assert.deepEqual(labelsOf()['pair-1.example.com'], ['keep'])
    })

    it('U4.2 keeps labels through reconciliation and the DNS fix’s re-store; an import leaves them absent', async () => {
      pairs.setLabels(manager, 'pair-1.example.com', { labels: ['slice-a'] })
      pairs.setLabels(manager, 'pair-3.example.com', { labels: ['slice-b'] })
      // The DNS fix re-stores the pool with the record's new id.
      const recordId = pairs.pool()[0]!.recordId
      a.removeRecord('example.com', recordId)
      await pairs.reconcile()
      clock += DNS_CHECK_MS
      await pairs.reconcile()
      assert.notEqual(pairs.pool()[0]!.recordId, recordId)
      assert.deepEqual(labelsOf(), {
        'pair-1.example.com': ['slice-a'],
        'pair-2.example.com': undefined,
        'pair-3.example.com': ['slice-b'],
      })
      pairs.remove(manager, 'pair-2.example.com')
      await pairs.import(manager, { names: ['pair-2.example.com'] })
      assert.deepEqual(labelsOf(), {
        'pair-1.example.com': ['slice-a'],
        'pair-2.example.com': undefined,
        'pair-3.example.com': ['slice-b'],
      })
      assert.equal(
        pairs.list(false).pairs.find((p) => p.name === 'pair-2.example.com')!
          .labels,
        undefined,
      )
      const stored = JSON.parse(
        (
          database.db
            .prepare("SELECT value FROM settings WHERE area='addressPairs'")
            .get() as { value: string }
        ).value,
      ) as { pairs: Array<Record<string, unknown>> }
      const imported = stored.pairs.find(
        (pair) => pair.name === 'pair-2.example.com',
      )!
      assert.equal('labels' in imported, false)
    })

    it('U4.3 lists the pairs carrying a label, alone and with available', () => {
      pairs.setLabels(manager, 'pair-1.example.com', { labels: ['slice-a'] })
      pairs.setLabels(manager, 'pair-3.example.com', {
        labels: ['slice-a', 'other'],
      })
      insertClaim(
        database.db,
        'pair-1.example.com',
        '203.0.113.10',
        'do-a',
        'm-1',
        'assigned',
      )
      const names = (available: boolean, label?: string): string[] =>
        pairs.list(available, label).pairs.map((pair) => pair.name)
      assert.deepEqual(names(false, 'slice-a'), [
        'pair-1.example.com',
        'pair-3.example.com',
      ])
      assert.deepEqual(names(true, 'slice-a'), ['pair-3.example.com'])
      assert.deepEqual(names(false, 'other'), ['pair-3.example.com'])
      assert.deepEqual(names(false, 'none'), [])
      assert.deepEqual(names(false), [
        'pair-1.example.com',
        'pair-2.example.com',
        'pair-3.example.com',
      ])
    })

    it('U4.5 filters and holds only a free pair carrying the label, in the resolved region', () => {
      pairs.setLabels(manager, 'pair-2.example.com', { labels: ['slice-a'] })
      pairs.setLabels(manager, 'pair-3.example.com', { labels: ['slice-b'] })
      const labelled = pairs.filter(request({ addressPairLabel: 'slice-a' }))!
      assert.equal(labelled.holds(doA, offer('nyc3')), true)
      assert.equal(labelled.holds(doA, offer('sfo3')), false)
      assert.equal(
        labelled.holds(
          { name: 'digitalocean', account: 'do-b' } as MachineProvider,
          offer('nyc3'),
        ),
        false,
      )
      assert.equal(
        labelled.refusal('ubuntu 24.04'),
        'No free address pair labelled slice-a in a region that offers ubuntu 24.04',
      )
      const b2 = pairs.filter(request({ addressPairLabel: 'slice-b' }))!
      assert.equal(b2.holds(doA, offer('sfo3')), true)
      assert.equal(b2.holds(doA, offer('nyc3')), false)
      // An unlabelled request is unchanged: every free pair counts.
      const any = pairs.filter(request())!
      assert.equal(
        any.refusal('ubuntu 24.04'),
        'No free address pair in a region that offers ubuntu 24.04',
      )
      assert.equal(any.holds(doA, offer('sfo3')), true)
      // hold takes the labelled pair in nyc3, not pair-1 that sorts first.
      insertMachine(database.db, 'm-1', 'do-a', 'd-1', 'creating')
      pairs.hold(
        'm-1',
        request({ addressPairLabel: 'slice-a' }),
        doA,
        offer('nyc3'),
        lease,
      )
      assert.equal(states()['pair-2.example.com'], 'pending')
      assert.equal(states()['pair-1.example.com'], 'free')
      // The only slice-a pair is held now: none free is 422 naming the label.
      assert.equal(
        pairs
          .filter(request({ addressPairLabel: 'slice-a' }))!
          .holds(doA, offer('nyc3')),
        false,
      )
      assert.throws(
        () =>
          pairs.hold(
            'm-2',
            request({ addressPairLabel: 'slice-a' }),
            doA,
            offer('nyc3'),
            lease,
          ),
        machineRefused(
          'No free address pair labelled slice-a in a region that offers ubuntu 24.04',
        ),
      )
      // An unlabelled hold still takes the first free pair.
      insertMachine(database.db, 'm-3', 'do-a', 'd-3', 'creating')
      pairs.hold('m-3', request(), doA, offer('nyc3'), lease)
      assert.equal(states()['pair-1.example.com'], 'pending')
    })
  })

  describe('spend', () => {
    const october = Date.UTC(2026, 9, 1)
    const day = 24 * 3_600_000
    const lease: Actor = { role: 'manager', label: 'key:k1' }
    beforeEach(async () => {
      clock = october
      await pairs.import(manager, { names: ['pair-1.example.com'] })
      clock = october + 14 * day
      await pairs.import(manager, { names: ['pair-2.example.com'] })
      clock = Date.UTC(2026, 10, 8)
    })
    /** A closed or open row, as reconciliation or a claim writes it. */
    const span = (
      name: string,
      ip: string,
      kind: 'assigned' | 'outside' | 'gone',
      from: number,
      to: number | null,
    ): void => {
      database.db
        .prepare(
          'INSERT INTO address_assignments(name,ip,account,machine,droplet,state,claimed_by,via,created_at,assigned_at,released_at,release_via) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          name,
          ip,
          'do-a',
          kind === 'assigned' ? 'm-1' : null,
          kind === 'gone' ? null : 'd-1',
          to == null ? kind : 'released',
          'x',
          'reconcile',
          kind === 'assigned' ? from - 3_600_000 : from,
          kind === 'assigned' ? from : null,
          to,
          to == null ? null : 'reconcile',
        )
    }

    it('prices each pair’s unassigned hours from when it joined, up to $5 a month, and leaves out assigned, outside and gone hours', () => {
      const p1 = ['pair-1.example.com', '203.0.113.10'] as const
      span(...p1, 'assigned', october + day, october + 3 * day)
      span(...p1, 'outside', october + 4 * day, october + 5 * day)
      span(...p1, 'gone', october + 10 * day, october + 12 * day)
      // A pending row that never got the IP is unassigned time.
      insertClaim(database.db, ...p1, 'do-a', 'm-9', 'pending', october)
      database.db
        .prepare(
          "UPDATE address_assignments SET state='released', released_at=? WHERE machine='m-9'",
        )
        .run(october + day)
      const answer = pairs.spend('2026-10')
      assert.deepEqual(answer, {
        month: '2026-10',
        pairs: [
          {
            name: 'pair-1.example.com',
            ip: '203.0.113.10',
            account: 'do-a',
            unassignedHours: 744 - 48 - 24 - 48,
            assignedHours: 48,
            outsideHours: 24,
            goneHours: 48,
            dollars: Math.round(((5 * 624) / 672) * 1e6) / 1e6,
          },
          {
            name: 'pair-2.example.com',
            ip: '203.0.113.11',
            account: 'do-a',
            unassignedHours: 17 * 24,
            assignedHours: 0,
            outsideHours: 0,
            goneHours: 0,
            dollars: Math.round(((5 * 408) / 672) * 1e6) / 1e6,
          },
        ],
        total: Math.round(((5 * (624 + 408)) / 672) * 1e6) / 1e6,
      })
      assert.deepEqual(pairs.spendRows(october, october + 31 * day)[1], {
        kind: 'addressPairs',
        owner: 'address pool',
        item: 'pair-2.example.com',
        hours: 408,
        dollars: (5 * 408) / 672,
      })
      // A whole month never assigned costs the cap; a month before the pool, nothing.
      assert.equal(pairs.spend('2026-09').pairs.length, 0)
      clock = Date.UTC(2027, 0, 1)
      assert.deepEqual(
        pairs.spend('2026-11').pairs.map((pair) => pair.dollars),
        [5, 5],
      )
      assert.throws(() => pairs.spend('2026-13'), /month is YYYY-MM/)
      assert.throws(() => pairs.spend('Oct'), /month is YYYY-MM/)
    })

    it('stops pricing a pair found gone at that pass, and counts a part month as hours of 672', async () => {
      a.removeReservedIp('203.0.113.10')
      clock = Date.UTC(2026, 10, 4)
      await pairs.reconcile()
      clock = Date.UTC(2026, 10, 8)
      assert.deepEqual(
        pairs
          .spend(undefined)
          .pairs.map((pair) => [
            pair.unassignedHours,
            pair.goneHours,
            pair.dollars,
          ]),
        [
          [72, 96, Math.round(((5 * 72) / 672) * 1e6) / 1e6],
          [168, 0, 1.25],
        ],
      )
      assert.equal(pairs.spend(undefined).month, '2026-11')
      assert.equal(
        pairs.monthDollars(),
        Math.round(((5 * (72 + 168)) / 672) * 1e6) / 1e6,
      )
      // Assigned hours are free.
      a.addReservedIp('203.0.113.10', 'nyc3')
      insertMachine(database.db, 'm-1', 'do-a', 'd-1')
      clock += 1000
      await pairs.reconcile()
      await pairs.claim(lease, 'm-1', 'pair-2.example.com')
      const claimed = pairs.spend(undefined).pairs[1]!
      clock += day
      const day2 = pairs.spend(undefined).pairs[1]!
      assert.equal(day2.assignedHours, 24)
      assert.equal(day2.unassignedHours, claimed.unassignedHours)
      assert.equal(day2.dollars, claimed.dollars)
    })

    it('counts a pair removed and imported again only from the new import, each earlier row clipped, never below zero', async () => {
      const p1 = ['pair-1.example.com', '203.0.113.10'] as const
      span(...p1, 'assigned', october + day, october + 20 * day)
      span(...p1, 'outside', october + 2 * day, october + 3 * day)
      clock = october + 20 * day
      pairs.remove(manager, 'pair-1.example.com')
      clock = october + 16 * day
      // Imported again on day 16 (the clock set back so the earlier claim spans it).
      await pairs.import(manager, { names: ['pair-1.example.com'] })
      const p2 = ['pair-2.example.com', '203.0.113.11'] as const
      span(...p2, 'assigned', october, october + 31 * day)
      span(...p2, 'gone', october, october + 31 * day)
      clock = Date.UTC(2026, 10, 8)
      const [one, two] = pairs.spend('2026-10').pairs
      assert.deepEqual(
        [one?.unassignedHours, one?.assignedHours, one?.outsideHours],
        [15 * 24 - 4 * 24, 4 * 24, 0],
      )
      assert.deepEqual(
        [
          two?.unassignedHours,
          two?.assignedHours,
          two?.goneHours,
          two?.dollars,
        ],
        [0, 17 * 24, 17 * 24, 0],
      )
    })
  })
})
