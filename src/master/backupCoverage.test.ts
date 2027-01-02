import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'mocha'
import { clientPasswordHash } from '../auth/passwordKdf.js'
import { controlRequest } from '../node/control.js'
import {
  clientParameters,
  DEFAULT_PASSWORD_COSTS,
} from '../auth/passwordProtocol.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { DEBOUNCE_SECONDS } from '../shared/api/backups.js'
import { fakeSigningCertificate } from '../test/fakeAppleConnect.js'
import { FakePushService } from '../test/fakePushService.js'
import { FakeCloud } from '../test/fakeCloud.js'
import { FakeSpaces } from '../test/fakeSpaces.js'
import {
  Backups,
  parseBackupKey,
  restoreBackup,
  type BackupSetting,
} from './backup.js'
import { BACKUP_LEAVES_OUT, contentDigest } from './backupParts.js'
import { pushedDatabase } from '../test/splitBackup.js'
import { MeshCa } from './meshCa.js'
import { detachedLogHost } from './logs/host.js'
import { LogShipping } from './logs/shipping.js'
import { FakeOpenSearch } from '../test/fakeOpenSearch.js'
import { fakeConditioner } from '../test/fakeConditioner.js'
import { EventEmitter } from 'node:events'
import type { Link } from '../link/link.js'
import { NodeDevices } from './nodeDevices.js'
import type { NodeRegistry } from './nodes.js'
import { testDevicesArea, testSecretsArea } from './testDevicesSettings.js'
import { Settings } from './settings.js'
import { MasterDatabase } from './database.js'
import { MasterKeys } from './keys.js'
import { sshKeyPair } from './relay/onward.js'
import { localOperator, type Actor } from './roles.js'
import { TestStorage, type TestStorageRow } from './testStorage.js'
import type { CloudAccount } from './cloud/accounts.js'
import { storeSetting } from './settings.js'
import { verifyMeshLeaf, newEcKey, spkiBase64 } from '../node/x509.js'
import { openLogsDb } from '../node/logsDb.js'

/**
 * The §11 backup-coverage test for the 1.x schema: every table of
 * `master.sqlite` is in exactly one list below, and the lists say when a
 * change to it is backed up. A table that a settings write path writes is
 * Configuration.
 */
/** Backed up within the debounce of the settings edit that writes them (project secrets and the mesh CA: before they save). */
const CONFIGURATION = [
  'accounts',
  'account_emails',
  'api_keys',
  'apple_certificates',
  'apps',
  'backup_confirmations',
  'branch_rules',
  'build_number_schemes',
  'channels',
  'cloud_hosts',
  'conditioners',
  'groups',
  'group_apps',
  'group_members',
  'identities',
  'invitations',
  'mesh_ca',
  'node_devices',
  'node_engines',
  'nodes',
  'person_invitations',
  'project_apps',
  'project_secrets',
  'projects',
  'settings',
  'storage_locations',
  'test_storage',
  'ssh_certificates',
]
/**
 * History and state no settings edit writes, backed up by the half-hourly tick.
 * `build_numbers` and `build_number_last` are mostly the numbers runs
 * issue; a seed writes them too, and its audit row backs it up.
 * `mesh_certificates` are the certificates the master issues and renews,
 * with no audit row; a revocation is written in the transaction of a node
 * removal (a `nodes` edit) or a rename (its audit row), whose backup
 * carries it.
 */
// AWS's documented example secret, never a real one.
const AWS_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'

const HOURLY = [
  'account_devices',
  'app_branches',
  'apple_bundle_ids',
  'apple_cache',
  'apple_profiles',
  'apple_submissions',
  'apple_uploads',
  'audit',
  'automatic_attempts',
  'automatic_branches',
  'build_number_last',
  'build_number_reservations',
  'build_numbers',
  'build_provisioning',
  'build_publications',
  'build_reservations',
  'builds',
  'cloud_machines',
  'cloud_snapshots',
  'device_build_requests',
  'device_challenges',
  'device_farm_sessions',
  'devices',
  'graph_apps',
  'graphs',
  'host_receipts',
  'install_grants',
  'job_stages',
  'job_steps',
  'jobs',
  'mesh_certificates',
  'meta',
  'oauth_transactions',
  'push_triggers',
  'reservations',
  'resource_locks',
  'run_artifacts',
  'run_tests',
  'schedule_fires',
  'secret_audit',
  'sessions',
  'sqlite_sequence',
  'stashes',
  // Its rows for quarantined workers and for nodes that report `vmHost`;
  // any other worker reports its row again on its next connect.
  'worker_inventory',
  'xcode_mirrors',
  'test_machines',
  'test_machine_output',
  'address_assignments',
  'host_address_leases',
  'test_snapshots',
  'test_restores',
  'test_snapshot_transfers',
  // What each browser pool's machines last offered: a machine's probe writes it.
  'pool_browser_probes',
  // Which budget warnings each browser was sent: hashes, no address.
  'push_deliveries',
]
/** The backup's own record. */
const BOOKKEEPING = ['backup_parts', 'backup_runs']
/**
 * Left out: a master rebuilds them. The log of changes starts anew with the
 * restore's own row, a run's Masonfile is read from its repository, and a
 * browser that gets pop-ups puts itself back when its person signs in.
 */
const REBUILT = ['change_log', 'masonfiles', 'push_subscriptions']
/** Emptied by a restore: sessions and lockouts belong to the master that made them, and so do holder sessions' beats. */
const CLEARED_ON_RESTORE = [
  'master_sessions',
  'sign_in_failures',
  'holders',
  'holder_unreached',
]
/** Every settings area a running master registers. */
const SETTINGS_AREAS = [
  'apple',
  'backup',
  'buildNumbers',
  'cloud',
  'cloudAccounts',
  'cluster',
  'github',
  'host',
  'master',
  'nodeTypes',
  'signIn',
  'storage',
  'testStorage',
  'testMachines',
  'sshCa',
  'addressPairs',
  'logShipping',
  'testDevices',
  'testSecrets',
  'webPush',
]
/** A placeholder pool pair: the `addressPairs` area refuses API writes. */
const POOL_PAIR = {
  name: 'pair-1.example.com',
  ip: '203.0.113.10',
  account: 'do-a',
  region: 'nyc3',
  domain: 'example.com',
  label: 'pair-1',
  recordId: '1',
  addedAt: 1796032800000,
  addedBy: 'local operator',
}
/** Tables that belong in `logs.sqlite`, never in `master.sqlite`. */
const LOG_TABLES = ['device_commands', 'ssh_sessions', 'log_outbox']

const LISTS: Record<string, string[]> = {
  configuration: CONFIGURATION,
  hourly: HOURLY,
  bookkeeping: BOOKKEEPING,
  'left out': REBUILT,
  'cleared on restore': CLEARED_ON_RESTORE,
}

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))
const tablesOf = (db: DatabaseSync): string[] =>
  (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name)
const columnsOf = (db: DatabaseSync, table: string): string[] =>
  (
    db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{
      name: string
    }>
  ).map((row) => row.name)
/** A table's rows in a stable order, without the columns the digest leaves out. */
const rowsOf = (db: DatabaseSync, table: string): unknown[] => {
  const leftOut = BACKUP_LEAVES_OUT.columns[table] ?? []
  const columns = columnsOf(db, table).filter((name) => !leftOut.includes(name))
  const list = columns.map((name) => `"${name}"`).join(',')
  return db
    .prepare(`SELECT ${list} FROM "${table}" ORDER BY ${list}`)
    .all()
    .map((row) => ({ ...row }))
}
/**
 * Where each list's problems are; empty when every table is in exactly one
 * list and every listed table exists.
 */
function classificationProblems(tables: string[]): string[] {
  const problems: string[] = []
  for (const table of tables) {
    const lists = Object.keys(LISTS).filter((list) =>
      LISTS[list]!.includes(table),
    )
    if (lists.length === 0) problems.push(`${table} is in no list`)
    if (lists.length > 1) problems.push(`${table} is in ${lists.join(' and ')}`)
  }
  for (const [list, names] of Object.entries(LISTS))
    for (const name of names)
      if (!tables.includes(name))
        problems.push(`${name} (${list}) is not in the schema`)
  return problems
}

describe('Backup coverage of the 1.x master schema', function () {
  this.timeout(180_000)

  it('U13.22a every table of a freshly migrated master.sqlite is in exactly one list, and every listed table exists', () => {
    const dir = root('coverage-schema-')
    const database = new MasterDatabase(
      new DatabaseSync(path.join(dir, 'master.sqlite')),
    )
    try {
      assert.deepEqual(classificationProblems(tablesOf(database.db)), [])
      // A new table, or a listed one that went away, fails the test.
      assert.deepEqual(
        classificationProblems([...tablesOf(database.db), 'new_table']),
        ['new_table is in no list'],
      )
      assert.deepEqual(
        classificationProblems(
          tablesOf(database.db).filter((name) => name !== 'nodes'),
        ),
        ['nodes (configuration) is not in the schema'],
      )
      HOURLY.push('nodes')
      try {
        assert.deepEqual(classificationProblems(tablesOf(database.db)), [
          'nodes is in configuration and hourly',
        ])
      } finally {
        HOURLY.pop()
      }
    } finally {
      database.db.close()
    }
  })

  it('U13.22c no log table is in master.sqlite, and every column and table the digest leaves out exists', () => {
    const dir = root('coverage-logs-')
    const database = new MasterDatabase(
      new DatabaseSync(path.join(dir, 'master.sqlite')),
    )
    try {
      const tables = tablesOf(database.db)
      assert.deepEqual(
        LOG_TABLES.filter((table) => tables.includes(table)),
        [],
      )
      for (const table of BACKUP_LEAVES_OUT.tables)
        assert(tables.includes(table), table)
      for (const table of [...BOOKKEEPING, ...REBUILT, ...CLEARED_ON_RESTORE])
        assert(BACKUP_LEAVES_OUT.tables.includes(table), table)
      // Each condition names columns the table has.
      for (const [table, condition] of Object.entries(BACKUP_LEAVES_OUT.rows))
        database.db.prepare(`SELECT 1 FROM "${table}" WHERE ${condition}`).all()
      for (const [table, columns] of Object.entries(BACKUP_LEAVES_OUT.columns))
        for (const column of columns)
          assert(
            columnsOf(database.db, table).includes(column),
            `${table}.${column}`,
          )
      // A log table in master.sqlite is caught.
      database.db.exec('CREATE TABLE log_outbox (id INTEGER PRIMARY KEY)')
      assert.deepEqual(
        LOG_TABLES.filter((table) => tablesOf(database.db).includes(table)),
        ['log_outbox'],
      )
    } finally {
      database.db.close()
    }
  })

  describe('on a running master', function () {
    let c: Cluster
    let cloud: FakeCloud
    const spaces = new FakeSpaces()
    let bare: string
    // The cases move the clock on by days and count the branch's commits, which
    // the first backup of a month starts again from one. So a clock that would
    // cross into a new month (UTC) on the way starts in that month.
    const today = new Date()
    const nextMonth = Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1)
    let clock =
      nextMonth - today.getTime() < 7 * 24 * 3_600_000
        ? nextMonth + 3_600_000
        : today.getTime()
    const TEAM = 'ABCDE12345'
    /** The master's backup timers, fired by hand on the fake clock. */
    interface Timer {
      fn: () => void
      ms: number
      at: number
      cleared: boolean
      fired: boolean
    }
    const timers: Timer[] = []
    before(async () => {
      const dir = root('coverage-cluster-')
      bare = path.join(dir, 'backup.git')
      execFileSync('git', ['init', '-q', '--bare', bare])
      await spaces.start()
      cloud = new FakeCloud(dir)
      cloud.spaces = spaces
      c = await cluster(path.join(dir, 'cluster'), {
        workers: [
          {
            name: 'w1',
            type: 'mac',
            labels: ['coverage'],
            slots: 2,
            workspaceRoots: [path.join(dir, 'workspaces')],
          },
        ],
        masterOptions: {
          now: () => clock,
          backupTimers: {
            set: (fn, ms): Timer => {
              const timer = {
                fn,
                ms,
                at: clock + ms,
                cleared: false,
                fired: false,
              }
              timers.push(timer)
              return timer
            },
            clear: (handle): void => {
              ;(handle as Timer).cleared = true
            },
          },
          cloudHosts: {
            provider: () => cloud,
            publicAddress: async () => '203.0.113.7',
            tickMs: 3_600_000,
            settleMs: 50,
          },
          spaces: {
            endpoint: () => spaces.endpoint,
            fetch: spaces.fetch,
            wait: async () => undefined,
            regions: ['sfo3'],
          },
        },
      })
    })
    after(async () => {
      await c?.close()
      await cloud?.close()
      await spaces.close()
    })
    const digest = async (): Promise<string> => {
      const master = c.master.master!
      const file = path.join(c.root, `digest-${Math.random()}.sqlite`)
      master.database.db.prepare('VACUUM INTO ?').run(file)
      try {
        return await contentDigest(
          file,
          parseBackupKey(master.backups.keyText()),
        )
      } finally {
        rmSync(file, { force: true })
      }
    }
    const runs = (): Array<{ status: string; commit_sha: string | null }> =>
      c.master
        .master!.database.db.prepare(
          'SELECT status,commit_sha FROM backup_runs ORDER BY id',
        )
        .all()
        .map((row) => ({ ...row })) as Array<{
        status: string
        commit_sha: string | null
      }>
    const head = (): string =>
      execFileSync('git', ['--git-dir', bare, 'rev-parse', 'backups'], {
        encoding: 'utf8',
      }).trim()

    it('U13.22b every settings area the running master registers is listed, and every listed area is registered', () => {
      assert.deepEqual(
        c.master.master!.settings.names(),
        [...SETTINGS_AREAS].sort(),
      )
    })

    it('U13.22d a backup of a master with a row in every configuration table restores every row, every settings area and every node unchanged', async () => {
      const master = c.master.master!
      const db = master.database.db
      // People: an administrator with an email, a tester invited, a group with a member.
      const parameters = clientParameters(
        '1f'.repeat(16),
        DEFAULT_PASSWORD_COSTS,
      )
      const ann = await master.people.create(localOperator, {
        name: 'Ann Coverage',
        username: 'ann',
        role: 'admin',
        emails: ['ann@example.test'],
        password: {
          clientHash: await clientPasswordHash('Ann-Horse-9-long', parameters),
          clientParameters: parameters,
        },
      })
      const tess = await master.people.create(localOperator, {
        name: 'Tess Tester',
        emails: ['tess@example.test'],
      })
      master.people.invite(localOperator, tess.id)
      // Sign-in identities and email invitations come from the host's sign-in.
      db.prepare(
        "INSERT INTO identities(account_id,provider,issuer,subject,email,email_verified) VALUES(?,'google','https://accounts.google.com','sub-1','tess@example.test',1)",
      ).run(tess.id)
      db.prepare(
        "INSERT INTO invitations(provider,issuer,email,creator,created_at,expires_at) VALUES('google','https://accounts.google.com','new@example.test',?,?,?)",
      ).run(ann.id, clock, clock + 86_400_000)
      // A project with an app (its channels) and rules, a build-number scheme and a secret.
      const repo = c.repo('fixtures/coverage')
      // No Masonfile: its pushes build nothing, so polls only look at it.
      repo.commit({ 'README.md': 'Coverage fixture' })
      master.saveProject(localOperator, 'coverage', {
        repository: repo.url,
        apps: [
          { bundleId: 'test.coverage', name: 'Coverage', platforms: ['ios'] },
        ],
        rules: [
          { pattern: 'master', mode: 'automatic' },
          { pattern: '*', mode: 'request' },
        ],
      })
      const project = master.projects.get('coverage') as { id: number }
      db.prepare(
        'INSERT INTO build_number_schemes(project_id,key,scheme) VALUES(?,\'ios\',\'{"format":"#"}\')',
      ).run(project.id)
      master.people.createGroup(localOperator, {
        name: 'Coverage testers',
        apps: [
          (
            db
              .prepare("SELECT id FROM apps WHERE slug='test.coverage'")
              .get() as {
              id: number
            }
          ).id,
        ],
        members: [tess.id],
      })
      master.keys.create(localOperator, { role: 'developer', name: 'ci' })
      const listed = master.keys.create(localOperator, {
        role: 'developer',
        name: 'devices',
        permissions: ['testDevices.read', 'testDevices.lease'],
      })
      // An Apple certificate, imported as a .p12.
      const made = fakeSigningCertificate(
        `Apple Distribution: Fake Team (${TEAM})`,
        TEAM,
      )
      writeFileSync(
        path.join(c.root, 'identity.pem'),
        made.privateKey! + made.certificate,
      )
      execFileSync(
        'openssl',
        [
          'pkcs12',
          '-export',
          '-in',
          'identity.pem',
          '-out',
          'identity.p12',
          '-passout',
          'pass:pw',
        ],
        { cwd: c.root, stdio: 'ignore' },
      )
      await master.appleSigning.certificates.importP12(
        TEAM,
        readFileSync(path.join(c.root, 'identity.p12')),
        'pw',
      )
      // Every settings area, a storage location and a cloud host.
      await master.settings.set(localOperator, 'cloudAccounts', {
        accounts: [
          {
            id: 'do',
            name: 'DigitalOcean',
            provider: 'digitalocean',
            key: 'dop_v1_' + 'c'.repeat(64),
          },
          // An AWS account: its secret access key is write-only, like any key.
          {
            id: 'df',
            name: 'Device Farm',
            provider: 'aws',
            key: AWS_SECRET,
            accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
            deviceFarmProject: 'mason-coverage',
          },
        ],
      })
      await master.settings.set(localOperator, 'cloud', {
        pools: [],
        deviceFarm: {
          account: 'df',
          limits: {
            df: {
              maxDevices: 1,
              idleReleaseMinutes: 5,
              sessionMinutes: 30,
              pricePerMinute: 0.17,
              monthlyBudget: 25,
            },
          },
        },
      })
      await master.settings.set(localOperator, 'nodeTypes', { mac: {} })
      await master.settings.set(localOperator, 'buildNumbers', {
        countBase: 0,
      })
      await master.settings.set(localOperator, 'host', {
        origin: 'https://mason.example.test',
      })
      await master.settings.set(localOperator, 'master', {
        origin: 'https://master.example.test',
      })
      await master.settings.set(localOperator, 'signIn', { methods: [] })
      await master.settings.set(localOperator, 'apple', { teams: {} })
      await master.settings.set(localOperator, 'cluster', {
        offlineGraceHours: 24,
      })
      await master.settings.set(localOperator, 'testStorage', {
        account: 'do',
        maxSpaces: 20,
      })
      // A test Space, made as Ann.
      await master.testStorage.create(
        { role: 'admin', accountId: ann.id, label: `account:${ann.id}` },
        { region: 'sfo3', name: 'coverage-space' },
      )
      await master.settings.set(localOperator, 'logShipping', {
        store: 'local',
        url: 'https://opensearch.example.test:9200',
        username: 'mason',
        retentionDays: 45,
      })
      await master.settings.set(localOperator, 'testDevices', {
        leaseMaxMinutes: 120,
      })
      await master.settings.set(localOperator, 'testSecrets', {
        ai: { jev: 'coverage-jev' },
      })
      // A node's device configuration: a shared device and its engine's row.
      master.nodeDevices.replace(localOperator, c.fingerprint('w1'), {
        devices: [{ id: 'mock-1', name: 'Coverage phone' }],
        engine: { adbPath: '/opt/android/platform-tools/adb' },
      })
      // Stored as the settings API stores a checked connection and a checked Space.
      const storage = {
        driver: 's3',
        s3: {
          endpoint: 'https://sfo3.digitaloceanspaces.com',
          bucket: 'mason-coverage',
          region: 'sfo3',
          accessKeyId: 'DO00COVERAGE',
          secretAccessKey: 'coverage-secret',
        },
      }
      db.prepare(
        "INSERT INTO settings(area,value,updated_at,updated_by) VALUES('github',?,?,'test'),('storage',?,?,'test')",
      ).run(
        JSON.stringify({ kind: 'token', token: 'ghp_fixture' }),
        clock,
        JSON.stringify(storage),
        clock,
      )
      master.storageLocations.remember(
        storage as Parameters<typeof master.storageLocations.remember>[0],
      )
      // A UDM conditioner, paired over HTTPS.
      const conditioner = await fakeConditioner()
      try {
        await master.conditioners.pair(
          localOperator,
          conditioner.address,
          conditioner.key,
        )
      } finally {
        await conditioner.stop()
      }
      await master.cloudHosts.create({
        name: 'coverage',
        account: 'do',
        region: 'sfo3',
        size: 's-1vcpu-1gb',
      })
      await master.settings.set(localOperator, 'backup', {
        repository: bare,
        branch: 'backups',
      })
      master.backups.confirm(ann.id)
      // A project secret, saved once the backup carrying it is pushed.
      await master.secrets.add(
        { actor: localOperator, address: '127.0.0.1' },
        'coverage',
        {
          name: 'TOKEN',
          kind: 'value',
          value: 'coverage-token',
          configs: '',
        },
      )
      // Sessions and lockouts, which a restore clears.
      db.prepare(
        "INSERT INTO master_sessions(hash,account_id,permission_version,csrf,address,created_at,expires_at) VALUES('h',?,0,'c','127.0.0.1',?,?)",
      ).run(ann.id, clock, clock + 3_600_000)
      db.prepare(
        "INSERT INTO sign_in_failures(key,failures,first_at) VALUES('ann',1,?)",
      ).run(clock)
      // Ended and reaped: a live one would be reaped by the running master's
      // sweep, whose audit row is a change to back up.
      db.prepare(
        "INSERT INTO holders(id,sub,started_at,last_seen_at,ended_at,ended_via,reaped_at) VALUES(?,'key:k1',?,?,?,'end',?)",
      ).run(`hs_${'c'.repeat(26)}`, clock, clock, clock, clock)
      db.prepare("INSERT INTO holder_unreached VALUES('mldsa65:gone',?,?)").run(
        `hs_${'d'.repeat(26)}`,
        clock,
      )
      await master.settings.set(localOperator, 'testMachines', {
        regions: ['nyc3'],
        maxTtlMinutes: 600,
      })
      storeSetting(
        db,
        'addressPairs',
        { pairs: [POOL_PAIR] },
        localOperator,
        clock,
      )
      // The SSH CA, made on the push-then-save path (backups are configured),
      // and a certificate it issued.
      await master.sshCa.ensure()
      db.prepare(
        'INSERT INTO ssh_certificates(serial,machine,principal,key_fingerprint,valid_after,valid_before,issued_at,revoked_at) VALUES(1,?,?,?,?,?,?,NULL)',
      ).run(
        'tm-aaaaaaaaaa',
        `key:${listed.id}`,
        'SHA256:coverage',
        clock - 300_000,
        clock + 86_400_000,
        clock,
      )
      // The push key, a browser subscribed with it, and what it was sent.
      const pushKey = master.push.key()
      const browser = new FakePushService().subscribe()
      const endpoint = 'https://fcm.googleapis.com/fcm/send/coverage'
      master.push.put(
        {
          actor: { role: 'admin', accountId: ann.id, label: 'account:ann' },
          accountId: ann.id,
          session: 'h',
        },
        { ...browser, endpoint },
      )
      db.prepare(
        "INSERT INTO push_deliveries(subscription,notice,occasion,state,expires_at,created_at) SELECT id,'cloudBudget','2026-12:80','sent',?,? FROM push_subscriptions",
      ).run(clock, clock)
      for (const table of [
        ...CONFIGURATION,
        ...CLEARED_ON_RESTORE,
        'push_subscriptions',
      ])
        assert(
          db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get() != null,
          `${table} has a row`,
        )
      for (const area of SETTINGS_AREAS)
        assert(master.settings.value(area) != null, `${area} is set`)

      // A mesh certificate issued before the backup.
      const leaf = master.mesh.certify(
        'mldsa65:coverage-node',
        'coverage-node',
        spkiBase64(newEcKey().privateKey),
      )!
      assert(
        db
          .prepare('SELECT 1 FROM mesh_certificates WHERE serial=?')
          .get(leaf.serial) != null,
      )

      const status = await master.backups.backup()
      assert.equal(status.backedUp, true, JSON.stringify(status))
      const target = path.join(c.root, 'restored.sqlite')
      await restoreBackup({
        repository: bare,
        branch: 'backups',
        key: master.backups.keyText(),
        target,
        scratch: path.join(c.root, 'restore-scratch'),
      })
      const restored = new MasterDatabase(new DatabaseSync(target))
      try {
        for (const table of CONFIGURATION)
          assert.deepEqual(
            rowsOf(restored.db, table),
            rowsOf(db, table),
            `${table} is restored unchanged`,
          )
        const settings = (from: DatabaseSync): Record<string, unknown> =>
          Object.fromEntries(
            (
              from.prepare('SELECT area,value FROM settings').all() as Array<{
                area: string
                value: string
              }>
            ).map((row) => [row.area, JSON.parse(row.value)]),
          )
        const values = settings(restored.db)
        for (const area of SETTINGS_AREAS)
          assert.deepEqual(values[area], master.settings.value(area), area)
        assert.deepEqual(values.cluster, { offlineGraceHours: 24 })
        assert.deepEqual(values.testStorage, {
          defaultTtlHours: 168,
          maxTtlHours: 720,
          maxSpaces: 20,
          account: 'do',
        })
        assert.deepEqual(
          {
            ...restored.db
              .prepare(
                "SELECT state,key_id IS NOT NULL keyed FROM test_storage WHERE name='coverage-space'",
              )
              .get(),
          },
          { state: 'ready', keyed: 1 },
        )
        assert.deepEqual(new MasterKeys(restored).get(listed.id)!.permissions, [
          'testDevices.read',
          'testDevices.lease',
        ])
        // The same push key and what was sent; not one browser's address.
        assert.deepEqual(values.webPush, { ...pushKey })
        assert.equal(rowsOf(db, 'push_deliveries').length, 1)
        assert.deepEqual(
          rowsOf(restored.db, 'push_deliveries'),
          rowsOf(db, 'push_deliveries'),
        )
        assert(!readFileSync(target).includes(endpoint))
        // What is left out restores empty, but for the restore's own rows:
        // the change log's first, and the run of the backup it opened.
        assert.deepEqual(
          BACKUP_LEAVES_OUT.tables.filter(
            (table) => rowsOf(restored.db, table).length > 0,
          ),
          ['backup_runs', 'change_log'],
        )
        assert.deepEqual(
          restored.db
            .prepare('SELECT entity,key,operation FROM change_log')
            .all()
            .map((row) => ({ ...row })),
          [{ entity: 'restore', key: '*', operation: 'put' }],
        )
        assert.deepEqual(
          restored.db
            .prepare('SELECT status,commit_sha,content_digest FROM backup_runs')
            .all()
            .map((row) => ({ ...row })),
          [
            {
              status: 'succeeded',
              commit_sha: head(),
              content_digest: null,
            },
          ],
        )
        // The restored CA still verifies the certificate issued before it.
        const ca = restored.db
          .prepare('SELECT certificate FROM mesh_ca')
          .get() as { certificate: string }
        assert.equal(
          verifyMeshLeaf(ca.certificate, leaf.certificate, 'coverage-node'),
          undefined,
        )
        assert(
          restored.db
            .prepare('SELECT 1 FROM mesh_certificates WHERE serial=?')
            .get(leaf.serial) != null,
        )
        assert.deepEqual(
          rowsOf(restored.db, 'node_devices').length,
          rowsOf(db, 'node_devices').length,
        )
        // The 1.x stand-in for §11's node_devices check.
        const nodes = (from: DatabaseSync): unknown[] =>
          from
            .prepare(
              'SELECT name,type,labels,slots,workspace_roots FROM nodes ORDER BY fingerprint',
            )
            .all()
            .map((row) => ({ ...row }))
        assert.deepEqual(nodes(restored.db), nodes(db))
        assert.deepEqual(
          {
            ...restored.db
              .prepare("SELECT type,labels,slots FROM nodes WHERE name='w1'")
              .get(),
          },
          { type: 'mac', labels: '["setup","coverage"]', slots: 2 },
        )
      } finally {
        restored.db.close()
      }
    })

    it('U13.22e an hour of an idle master keeps its digest, and the half-hourly tick records unchanged and checks the remote', async () => {
      const master = c.master.master!
      const db = master.database.db
      // Whatever settles after the setup (the project's first poll) is in the last push.
      await master.poller.poll()
      await new Promise((resolve) => setTimeout(resolve, 300))
      await master.backups.backup()
      const pushed = head()
      const before = await digest()
      const inventory = (): string =>
        (
          db
            .prepare(
              'SELECT inventory FROM worker_inventory WHERE fingerprint=?',
            )
            .get(c.fingerprint('w1')) as { inventory: string }
        ).inventory
      const reported = inventory()
      const lastChecked = (): unknown =>
        db.prepare('SELECT last_checked FROM automatic_branches').get()
      const checked = lastChecked()
      for (let minute = 0; minute < 60; minute += 15) {
        clock += 15 * 60_000
        // Repository polls, a worker reconnecting and reporting, and the hourly chores.
        await master.poller.poll()
        await c.drop('w1', 0)
        master.auth.prune()
        master.retention.cleanup()
        master.changes.compact()
      }
      // The reconnect's report differs: the worker's free disk moved.
      const report = JSON.parse(reported) as { freeDisk: number }
      await master.scheduler.connected(c.fingerprint('w1'), {
        request: async (method: string) => {
          assert.equal(method, 'worker.state')
          return {
            inventory: { ...report, freeDisk: report.freeDisk + 4096 },
            runs: [],
          }
        },
      } as unknown as Parameters<typeof master.scheduler.connected>[1])
      assert.notEqual(inventory(), reported)
      assert.notDeepEqual(lastChecked(), checked)
      assert.equal(await digest(), before)
      // A newly paired worker backs up before its first report: a master
      // with no report yet from w1 digests the same as one with it.
      const row = db
        .prepare('SELECT * FROM worker_inventory WHERE fingerprint=?')
        .get(c.fingerprint('w1')) as {
        fingerprint: string
        inventory: string
        quarantine: string | null
        updated: number
      }
      db.prepare('DELETE FROM worker_inventory WHERE fingerprint=?').run(
        c.fingerprint('w1'),
      )
      assert.equal(await digest(), before)
      db.prepare(
        'INSERT INTO worker_inventory(fingerprint,inventory,quarantine,updated) VALUES(?,?,?,?)',
      ).run(row.fingerprint, row.inventory, row.quarantine, row.updated)
      await master.backupTick()
      const last = runs().at(-1)!
      assert.equal(last.status, 'unchanged', JSON.stringify(runs()))
      // The remote was checked: the run holds the branch's head, which did not move.
      assert.equal(last.commit_sha, pushed)
      assert.equal(head(), pushed)
      assert.equal(master.backups.status().lastUnchanged!.commit, pushed)
    })

    it('U13.22f restoreBackup --date falls back to the newest earlier daily snapshot', async () => {
      const master = c.master.master!
      const db = master.database.db
      const daily = (): string[] =>
        execFileSync(
          'git',
          ['--git-dir', bare, 'ls-tree', '--name-only', 'backups', 'daily/'],
          { encoding: 'utf8' },
        )
          .split('\n')
          .filter((line) => line !== '')
          .sort()
      const earlier = daily()
      const quiet = earlier.at(-1)!
      // Three days later a change pushes the next daily snapshot.
      clock += 3 * 24 * 3_600_000
      const dayOf = (time: number): string =>
        new Date(time).toISOString().slice(0, 10)
      db.prepare(
        "UPDATE accounts SET name='Dated-Restore-Marker' WHERE id=(SELECT MIN(id) FROM accounts)",
      ).run()
      const status = await master.backups.backup()
      assert.equal(status.lastSuccess!.at, clock, JSON.stringify(status))
      assert.deepEqual(daily(), [...earlier, `daily/${dayOf(clock)}`])
      const target = path.join(c.root, 'dated.sqlite')
      const restore = async (
        date: string,
      ): Promise<{ source: string; marked: boolean }> => {
        rmSync(target, { force: true })
        const { source } = await restoreBackup({
          repository: bare,
          branch: 'backups',
          key: master.backups.keyText(),
          date,
          target,
          scratch: path.join(c.root, 'restore-scratch'),
        })
        const restored = new DatabaseSync(target)
        try {
          return {
            source,
            marked:
              restored
                .prepare(
                  "SELECT 1 FROM accounts WHERE name='Dated-Restore-Marker'",
                )
                .get() != null,
          }
        } finally {
          restored.close()
        }
      }
      // The day before the change has no file: the quiet days' snapshot holds it.
      assert.deepEqual(await restore(dayOf(clock - 24 * 3_600_000)), {
        source: quiet,
        marked: false,
      })
      assert.deepEqual(await restore(dayOf(clock)), {
        source: `daily/${dayOf(clock)}`,
        marked: true,
      })
      const first = earlier[0]!.slice('daily/'.length, 'daily/'.length + 10)
      const before = dayOf(Date.parse(first) - 24 * 3_600_000)
      await assert.rejects(
        restore(before),
        new RegExp(`No backup on or before ${before}`),
      )
    })

    const live = (): Timer[] =>
      timers.filter((timer) => !timer.cleared && !timer.fired)
    /** Fires a backup timer and waits for its backup. */
    const fire = async (timer: Timer): Promise<void> => {
      timer.fired = true
      timer.fn()
      await c.master.master!.backups.backup()
    }
    /** Moves the clock on by `ms`, firing each timer as its time comes; the times the backups started. */
    const advance = async (ms: number): Promise<number[]> => {
      const end = clock + ms
      const started: number[] = []
      for (;;) {
        const next = live()
          .filter((timer) => timer.at <= end)
          .sort((a, b) => a.at - b.at)[0]
        if (next == null) break
        clock = Math.max(clock, next.at)
        started.push(clock)
        await fire(next)
      }
      clock = end
      return started
    }
    const commits = (): number =>
      Number(
        execFileSync(
          'git',
          ['--git-dir', bare, 'rev-list', '--count', 'backups'],
          { encoding: 'utf8' },
        ).trim(),
      )
    /**
     * Configures backups when no earlier case did (a case run on its own),
     * then settles whatever is scheduled, so each case starts quiet.
     */
    const quiet = async (): Promise<void> => {
      const master = c.master.master!
      if (!master.backups.status().configured) {
        await master.settings.set(localOperator, 'backup', {
          repository: bare,
          branch: 'backups',
        })
        // The save's new deploy key is untried, so it schedules nothing: a
        // plain backup tries it and writes the branch, as the half-hourly one would.
        await master.backups.backup()
      }
      for (const timer of live()) await fire(timer)
      clock += 3_600_000
    }
    const secretIn = (name: string, from: DatabaseSync): boolean =>
      from.prepare('SELECT 1 FROM project_secrets WHERE name=?').get(name) !=
      null
    /** The newest pushed snapshot, opened with the backup key. */
    const pushedSnapshot = (): DatabaseSync =>
      pushedDatabase(bare, 'backups', c.master.master!.backups.keyText())

    it('U13.22g a project-secret change pushes before it saves, and is refused with nothing saved when the push fails', async () => {
      await quiet()
      const master = c.master.master!
      const db = master.database.db
      const caller = { actor: localOperator, address: '127.0.0.1' }
      const repo = c.repo('fixtures/secret-coverage')
      repo.commit({ 'README.md': 'Secret coverage fixture' })
      master.saveProject(localOperator, 'secret-coverage', {
        repository: repo.url,
      })
      await quiet()
      const pushes = commits()
      await master.secrets.add(caller, 'secret-coverage', {
        name: 'PUSHED_FIRST',
        kind: 'value',
        value: 'pushed-value',
        configs: '',
      })
      assert.equal(commits(), pushes + 1)
      assert.equal(runs().at(-1)!.status, 'succeeded')
      const pushed = pushedSnapshot()
      try {
        assert(secretIn('PUSHED_FIRST', pushed), 'the push carried it')
      } finally {
        pushed.close()
      }
      assert(secretIn('PUSHED_FIRST', db), 'then it saved')
      // The repository is gone: the change is refused and nothing saved.
      renameSync(bare, `${bare}.away`)
      try {
        await assert.rejects(
          master.secrets.add(caller, 'secret-coverage', {
            name: 'NEVER_SAVED',
            kind: 'value',
            value: 'never-saved',
            configs: '',
          }),
          /^BackupRefused: Not saved: the backup could not be pushed \(|Not saved: the backup could not be pushed \(/,
        )
      } finally {
        renameSync(`${bare}.away`, bare)
      }
      assert(!secretIn('NEVER_SAVED', db))
      assert.equal(commits(), pushes + 1)
      assert.equal(runs().at(-1)!.status, 'failed')
      // The failure is retried a minute later, and the retry pushes.
      assert.equal(live().length, 1)
      assert.equal(live()[0]!.ms, 60_000)
      await advance(60_000)
      assert.equal(runs().at(-1)!.status, 'succeeded')
      assert.equal(live().length, 0)
    })

    it('U13.22w a mesh CA creation pushes before it saves, and saves nothing when the push fails', async () => {
      await quiet()
      const master = c.master.master!
      const db = master.database.db
      const caRow = (from: DatabaseSync): string | undefined =>
        (
          from.prepare('SELECT certificate FROM mesh_ca').get() as
            | { certificate: string }
            | undefined
        )?.certificate
      // A master restored from a backup without its CA makes a new one.
      db.prepare('DELETE FROM mesh_ca').run()
      // The repository is gone: nothing is saved, and the CA waits.
      renameSync(bare, `${bare}.away`)
      try {
        assert.equal(await master.meshCa.ensure(), undefined)
      } finally {
        renameSync(`${bare}.away`, bare)
      }
      assert.equal(caRow(db), undefined)
      assert.equal(master.meshCa.state().state, 'pending')
      assert.match(
        master.notices().join('\n'),
        /The cluster mesh is waiting for a backup: Not saved: the backup could not be pushed \(/,
      )
      // The repository is back: the next backup succeeds and the CA follows
      // at once, pushed before it is saved.
      const pushes = commits()
      await master.backups.backup()
      const made = await master.meshCa.ensure()
      assert(made != null)
      assert.equal(caRow(db), made.certificate)
      assert(commits() >= pushes + 1)
      const pushed = pushedSnapshot()
      try {
        assert.equal(caRow(pushed), made.certificate, 'the push carried it')
      } finally {
        pushed.close()
      }
      assert.equal(master.meshCa.state().state, 'ready')
      assert(!master.notices().some((notice) => /mesh/i.test(notice)))
      // Its retry timer is gone with the backup's.
      for (const timer of live()) await fire(timer)
      assert.equal(live().length, 0)
    })

    it('U13.22x an unbacked mesh CA is in the first backup after backups are configured', async () => {
      // The cluster's master made its CA at start, before backups were
      // configured: the backups since carry it, and it reads as backed up.
      await quiet()
      const master = c.master.master!
      const pushed = pushedSnapshot()
      try {
        assert.equal(
          (
            pushed.prepare('SELECT certificate FROM mesh_ca').get() as {
              certificate: string
            }
          ).certificate,
          master.meshCa.row()!.certificate,
        )
      } finally {
        pushed.close()
      }
      assert.equal(master.meshCa.view()!.backedUp, true)
      // On a fresh master, unbacked until its first backup.
      const fresh = new MasterDatabase(
        new DatabaseSync(path.join(c.root, `unbacked-${Date.now()}.sqlite`)),
      )
      const freshBare = path.join(c.root, `unbacked-${Date.now()}.git`)
      execFileSync('git', ['init', '-q', '--bare', freshBare])
      const settings = new Settings(fresh)
      const freshDir = path.join(c.root, `unbacked-dir-${Date.now()}`)
      mkdirSync(freshDir, { mode: 0o700 })
      const backups = new Backups({
        master: fresh,
        dir: freshDir,
        scratch: path.join(c.root, `unbacked-scratch-${Date.now()}`),
        setting: (): BackupSetting | undefined =>
          settings.value('backup') as BackupSetting | undefined,
        fingerprint: 'mldsa65:unbacked',
      })
      settings.register('backup', backups.area())
      const lines: string[] = []
      const ca = new MeshCa({
        master: fresh,
        backups,
        fingerprint: 'mldsa65:unbacked',
        log: (line): void => {
          lines.push(line)
        },
      })
      const row = (await ca.ensure())!
      assert.equal(ca.state().state, 'unbacked')
      await settings.set(localOperator, 'backup', {
        repository: freshBare,
        branch: 'backups',
      })
      await backups.backup()
      const snapshot = pushedDatabase(freshBare, 'backups', backups.keyText())
      try {
        assert.equal(
          (
            snapshot.prepare('SELECT certificate FROM mesh_ca').get() as {
              certificate: string
            }
          ).certificate,
          row.certificate,
        )
      } finally {
        snapshot.close()
      }
      assert.equal(ca.state().state, 'ready')
      assert.equal(lines.at(-1), 'mesh CA: backed up')
      ca.stop()
      fresh.db.close()
    })

    it('U13.22h a settings change backs up at once when the previous backup is 30 minutes old or more', async () => {
      await quiet()
      const master = c.master.master!
      const pushes = commits()
      clock += 120_000
      await master.settings.set(localOperator, 'buildNumbers', {
        countBase: 1,
      })
      assert.equal(live().length, 1)
      assert.equal(live()[0]!.ms, 0, 'at once')
      assert.equal(master.backups.status().nextAt, clock)
      await fire(live()[0]!)
      assert.equal(runs().at(-1)!.status, 'succeeded')
      assert.equal(commits(), pushes + 1)
      const snapshot = pushedSnapshot()
      try {
        assert.deepEqual(
          JSON.parse(
            (
              snapshot
                .prepare("SELECT value FROM settings WHERE area='buildNumbers'")
                .get() as { value: string }
            ).value,
          ),
          master.settings.value('buildNumbers'),
        )
      } finally {
        snapshot.close()
      }
    })

    it('U13.24a pairing, renaming and removing a UDM conditioner each back up; its health poll does not, and leaves the digest unchanged', async () => {
      const master = c.master.master!
      const fake = await fakeConditioner()
      try {
        let id = 0
        const steps: Array<[string, () => Promise<unknown>, number]> = [
          [
            'pair',
            async (): Promise<number> =>
              (id = (
                await master.conditioners.pair(
                  localOperator,
                  fake.address,
                  fake.key,
                )
              ).id),
            1,
          ],
          [
            'rename',
            async (): Promise<unknown> =>
              master.conditioners.rename(localOperator, id, 'Debounced UDM'),
            1,
          ],
          [
            'poll',
            async (): Promise<void> => await master.conditioners.poll(id),
            0,
          ],
          [
            'remove',
            async (): Promise<void> =>
              await master.conditioners.remove(localOperator, id),
            1,
          ],
        ]
        for (const [step, run, scheduled] of steps) {
          await quiet()
          clock += 120_000
          const before = await digest()
          await run()
          assert.equal(live().length, scheduled, step)
          if (scheduled === 0) assert.equal(await digest(), before, step)
          else assert.notEqual(await digest(), before, step)
        }
      } finally {
        await fake.stop()
      }
    })

    it('U13.22i otherwise it backs up 30 minutes after the previous backup, and a stream of edits backs up every 30 minutes', async () => {
      const wait = DEBOUNCE_SECONDS * 1000
      assert.equal(wait, 30 * 60_000)
      await quiet()
      const master = c.master.master!
      await master.backups.backup()
      const previous = clock
      clock += 30_000
      master.people.createGroup(localOperator, { name: 'Debounced group' })
      assert.equal(live().length, 1)
      assert.equal(live()[0]!.at, previous + wait)
      const scheduled = timers.length
      clock += 20_000
      master.keys.create(localOperator, { role: 'developer', name: 'joined' })
      assert.equal(timers.length, scheduled, 'the second edit joined it')
      const pushes = commits()
      assert.deepEqual(await advance(wait - 50_000), [previous + wait])
      assert.equal(commits(), pushes + 1)
      // A stream of edits every five minutes for an hour and a half.
      const step = wait / 6
      const started: number[] = []
      for (let i = 0; i < 18; i++) {
        started.push(...(await advance(step)))
        await master.settings.set(localOperator, 'buildNumbers', {
          countBase: 100 + i,
        })
      }
      started.push(...(await advance(wait + 10_000)))
      assert(started.length >= 3, String(started))
      for (let i = 1; i < started.length; i++)
        assert.equal(started[i]! - started[i - 1]!, wait)
      assert.equal(live().length, 0, 'the last backup held the last edit')
      assert.equal(
        (master.settings.value('buildNumbers') as { countBase: number })
          .countBase,
        117,
      )
    })

    it('U13.22j the half-hourly tick pushes only when the contents changed, and checks the remote with ls-remote when they did not', async () => {
      await quiet()
      const master = c.master.master!
      const db = master.database.db
      await master.backupTick()
      // Run history, which no settings edit writes, changed: the tick pushes it.
      db.prepare(
        "INSERT INTO meta(key,value) VALUES('hourly-history',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).run(String(clock))
      const pushes = commits()
      clock += 3_600_000
      await master.backupTick()
      assert.equal(runs().at(-1)!.status, 'succeeded')
      assert.equal(commits(), pushes + 1)
      // Nothing changed: the tick pushes nothing, and asks the remote.
      clock += 3_600_000
      await master.backupTick()
      assert.equal(runs().at(-1)!.status, 'unchanged')
      assert.equal(runs().at(-1)!.commit_sha, head())
      assert.equal(commits(), pushes + 1)
      // A remote that went away fails the unchanged tick: it did ask.
      renameSync(bare, `${bare}.away`)
      try {
        clock += 3_600_000
        await master.backupTick()
        assert.equal(runs().at(-1)!.status, 'failed')
        assert.match(
          master.backups.notice()!,
          /^The last backup failed: .*backup\.git/,
        )
      } finally {
        renameSync(`${bare}.away`, bare)
      }
    })

    it('U13.22k an unchanged database records unchanged and pushes nothing, whichever trigger ran it', async () => {
      await quiet()
      const master = c.master.master!
      await master.backups.backup()
      assert.equal(runs().at(-1)!.status, 'unchanged')
      const pushes = commits()
      const unchanged = (trigger: string): void => {
        assert.equal(runs().at(-1)!.status, 'unchanged', trigger)
        assert.equal(commits(), pushes, trigger)
      }
      // An edit's timer, with nothing in it that a restore brings back.
      clock += 600_000
      master.database.edited()
      await fire(live()[0]!)
      unchanged('debounced')
      // A retry, after a failure.
      renameSync(bare, `${bare}.away`)
      try {
        await master.backups.backup()
      } finally {
        renameSync(`${bare}.away`, bare)
      }
      assert.equal(runs().at(-1)!.status, 'failed')
      await advance(60_000)
      unchanged('retry')
      // The half-hourly tick.
      clock += 3_600_000
      await master.backupTick()
      unchanged('half-hourly')
      // mason backup.
      const status = (await controlRequest(c.master.dir, 'backup')) as {
        backedUp: boolean
        lastSuccess?: { commit: string }
      }
      assert.equal(status.backedUp, true)
      assert.equal(status.lastSuccess!.commit, head())
      unchanged('mason backup')
      // POST /api/v2/backups.
      const posted = await c.api('POST', '/api/v2/backups', {})
      assert.equal(posted.status, 200, posted.text)
      assert.equal(posted.json.lastUnchanged.commit, head())
      unchanged('POST /api/v2/backups')
      assert.equal(live().length, 0)
    })

    it('U13.22l a cluster setting change backs up at once when the previous backup is 30 minutes old or more', async () => {
      await quiet()
      const master = c.master.master!
      const pushes = commits()
      clock += 120_000
      await master.settings.set(localOperator, 'cluster', {
        offlineGraceHours: 36,
      })
      assert.equal(live().length, 1)
      assert.equal(live()[0]!.ms, 0, 'at once')
      await fire(live()[0]!)
      assert.equal(runs().at(-1)!.status, 'succeeded')
      assert.equal(commits(), pushes + 1)
      const snapshot = pushedSnapshot()
      try {
        assert.deepEqual(
          JSON.parse(
            (
              snapshot
                .prepare("SELECT value FROM settings WHERE area='cluster'")
                .get() as { value: string }
            ).value,
          ),
          { offlineGraceHours: 36 },
        )
      } finally {
        snapshot.close()
      }
    })

    it('U13.22m a key made with a permission list backs up within the debounce, with its list', async () => {
      await quiet()
      const master = c.master.master!
      const pushes = commits()
      clock += 120_000
      const made = master.keys.create(localOperator, {
        role: 'tester',
        name: 'listed backup',
        permissions: ['testDevices.read'],
      })
      assert.equal(live().length, 1)
      assert.equal(live()[0]!.ms, 0, 'at once')
      await fire(live()[0]!)
      assert.equal(runs().at(-1)!.status, 'succeeded')
      assert.equal(commits(), pushes + 1)
      const snapshot = pushedSnapshot()
      try {
        assert.equal(
          (
            snapshot
              .prepare('SELECT permissions FROM api_keys WHERE id=?')
              .get(made.id) as { permissions: string }
          ).permissions,
          '["testDevices.read"]',
        )
      } finally {
        snapshot.close()
      }
    })

    /** A manager made for test storage's backup cases, and their actor. */
    const storageOwner = async (name: string): Promise<Actor> => {
      const person = await c.master.master!.people.create(localOperator, {
        name,
        role: 'manager',
        emails: [`${name.toLowerCase()}@example.test`],
      })
      return {
        role: 'manager',
        accountId: person.id,
        label: `account:${person.id}`,
      }
    }
    const storageRow = (
      from: DatabaseSync,
      name: string,
    ): TestStorageRow | undefined => {
      const row = from
        .prepare('SELECT * FROM test_storage WHERE name=?')
        .get(name)
      return row == null ? undefined : ({ ...row } as unknown as TestStorageRow)
    }
    const lastEdit = (): string => {
      const row = c.master
        .master!.database.db.prepare(
          "SELECT action FROM audit WHERE action LIKE 'testStorage.%' ORDER BY id DESC LIMIT 1",
        )
        .get() as { action: string }
      return row.action
    }

    it('U13.22n a test Space’s create and its delete each back up within the debounce, the snapshot after each holding its end state', async () => {
      const owner = await storageOwner('Tia')
      await quiet()
      const master = c.master.master!
      const pushes = commits()
      clock += 120_000
      await master.testStorage.create(owner, {
        region: 'sfo3',
        name: 'coverage-backed',
      })
      assert.equal(lastEdit(), 'testStorage.ready')
      assert.equal(live().length, 1)
      assert.equal(live()[0]!.ms, 0, 'at once')
      await fire(live()[0]!)
      assert.equal(runs().at(-1)!.status, 'succeeded')
      assert.equal(commits(), pushes + 1)
      let snapshot = pushedSnapshot()
      try {
        const row = storageRow(snapshot, 'coverage-backed')!
        assert.equal(row.state, 'ready')
        assert.equal(
          row.key_id,
          storageRow(master.database.db, 'coverage-backed')!.key_id,
        )
        assert.notEqual(row.key_id, null)
      } finally {
        snapshot.close()
      }
      await quiet()
      clock += 120_000
      master.testStorage.delete(owner, 'coverage-backed')
      assert.equal(live().length, 1)
      assert.equal(live()[0]!.ms, 0, 'at once')
      await master.testStorage.idle()
      assert.equal(lastEdit(), 'testStorage.deleted')
      assert.equal(live().length, 1, 'the teardown’s edit joins it')
      await fire(live()[0]!)
      assert.equal(commits(), pushes + 2)
      snapshot = pushedSnapshot()
      try {
        const row = storageRow(snapshot, 'coverage-backed')!
        assert.equal(row.state, 'deleted')
        assert.equal(row.delete_reason, 'deleted')
        assert.equal(row.deleted_at, clock)
      } finally {
        snapshot.close()
      }
    })

    it('U13.22o a row restored from before its Space was deleted reads ready, and the restored master’s first pass finds the Space missing and marks it deleted', async () => {
      const owner = await storageOwner('Rex')
      await quiet()
      const master = c.master.master!
      clock += 120_000
      await master.testStorage.create(owner, {
        region: 'sfo3',
        name: 'coverage-restored',
      })
      await fire(live()[0]!)
      // Deleted after the snapshot, which is not pushed again.
      master.testStorage.delete(owner, 'coverage-restored')
      await master.testStorage.idle()
      assert(!spaces.buckets.has('coverage-restored'))
      const target = path.join(c.root, 'restored-storage.sqlite')
      rmSync(target, { force: true })
      await restoreBackup({
        repository: bare,
        branch: 'backups',
        key: master.backups.keyText(),
        target,
        scratch: path.join(c.root, 'restore-storage-scratch'),
      })
      const restored = new MasterDatabase(new DatabaseSync(target), () => clock)
      try {
        const row = storageRow(restored.db, 'coverage-restored')!
        assert.equal(row.state, 'ready')
        assert(row.expires_at > clock)
        assert.deepEqual(
          {
            ...restored.db
              .prepare('SELECT disabled,removed_at FROM accounts WHERE id=?')
              .get(owner.accountId!),
          },
          { disabled: 0, removed_at: null },
        )
        const storage = new TestStorage({
          master: restored,
          masterId: 'm1',
          setting: (): undefined => undefined,
          accounts: (): CloudAccount[] => [],
          provider: (): FakeCloud => cloud,
          spaces: {
            endpoint: (): string => spaces.endpoint,
            fetch: spaces.fetch,
            wait: async (): Promise<void> => undefined,
            regions: ['sfo3'],
          },
          log: (): void => undefined,
        })
        // The first pass measures, finds NoSuchBucket, and tears the row
        // down; the key and the bucket already gone count as done.
        await storage.pass()
        const gone = storageRow(restored.db, 'coverage-restored')!
        assert.equal(gone.state, 'deleted')
        assert.equal(gone.delete_reason, 'missing')
        assert.equal(gone.error, null)
        assert.deepEqual(
          {
            ...restored.db
              .prepare(
                "SELECT actor,target,via FROM audit WHERE action='testStorage.reap' ORDER BY id DESC LIMIT 1",
              )
              .get(),
          },
          { actor: null, target: 'coverage-restored missing', via: 'reaper' },
        )
      } finally {
        restored.db.close()
      }
    })

    it('U6.7 a test Space’s cors backs up with its create and with each change, and a restore keeps it', async () => {
      const owner = await storageOwner('Cora')
      await quiet()
      const master = c.master.master!
      clock += 120_000
      const cors = {
        origins: ['https://example.com'],
        methods: ['GET', 'PUT'],
        allowedHeaders: ['*'],
        maxAgeSeconds: 3000,
      }
      await master.testStorage.create(owner, {
        region: 'sfo3',
        name: 'coverage-cors',
        cors: { origins: cors.origins, methods: cors.methods },
      })
      await fire(live()[0]!)
      let snapshot = pushedSnapshot()
      try {
        assert.deepEqual(
          JSON.parse(storageRow(snapshot, 'coverage-cors')!.cors!),
          cors,
        )
      } finally {
        snapshot.close()
      }
      await quiet()
      clock += 120_000
      await master.testStorage.setCors(owner, 'coverage-cors', { origins: [] })
      assert.equal(lastEdit(), 'testStorage.cors')
      assert.equal(live().length, 1)
      assert.equal(live()[0]!.ms, 0, 'at once')
      await fire(live()[0]!)
      snapshot = pushedSnapshot()
      try {
        assert.equal(storageRow(snapshot, 'coverage-cors')!.cors, null)
      } finally {
        snapshot.close()
      }
      await quiet()
      clock += 120_000
      await master.testStorage.setCors(owner, 'coverage-cors', cors)
      await fire(live()[0]!)
      // A name of its own in the run's fresh root: nothing to delete first.
      const target = path.join(c.root, 'restored-cors.sqlite')
      await restoreBackup({
        repository: bare,
        branch: 'backups',
        key: master.backups.keyText(),
        target,
        scratch: path.join(c.root, 'restore-cors-scratch'),
      })
      const restored = new MasterDatabase(new DatabaseSync(target), () => clock)
      try {
        assert.deepEqual(
          JSON.parse(storageRow(restored.db, 'coverage-cors')!.cors!),
          cors,
        )
      } finally {
        restored.db.close()
      }
    })

    it('U9.4 a test Space’s labels back up with its create, and a restore keeps them', async () => {
      const owner = await storageOwner('Lena')
      await quiet()
      const master = c.master.master!
      clock += 120_000
      await master.testStorage.create(owner, {
        region: 'sfo3',
        name: 'coverage-labels',
        labels: ['ci', 'run:42'],
      })
      await fire(live()[0]!)
      const snapshot = pushedSnapshot()
      try {
        assert.equal(
          storageRow(snapshot, 'coverage-labels')!.labels,
          '["ci","run:42"]',
        )
      } finally {
        snapshot.close()
      }
      // A name of its own in the run's fresh root: nothing to delete first.
      const target = path.join(c.root, 'restored-labels.sqlite')
      await restoreBackup({
        repository: bare,
        branch: 'backups',
        key: master.backups.keyText(),
        target,
        scratch: path.join(c.root, 'restore-labels-scratch'),
      })
      const restored = new MasterDatabase(new DatabaseSync(target), () => clock)
      try {
        assert.equal(
          storageRow(restored.db, 'coverage-labels')!.labels,
          '["ci","run:42"]',
        )
      } finally {
        restored.db.close()
      }
    })

    it('U13.22p a restore keeps test machines and their init output', async () => {
      await quiet()
      const master = c.master.master!
      const db = master.database.db
      // Written by hand, as the fixture's: no account, so no reaper listing.
      db.prepare(
        `INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,reason,init_sha256,init_exit,created_at,expires_at,destroyed_at,holder)
         VALUES('tm-aaaaaaaaaa','key:k1','backup','["ci"]','{}','ubuntu','24.04','x64','fixture',NULL,'fixture','vm',2,4,20,0,'{}','inbound','ssh-ed25519 AAAA','k','destroyed','ttl',?,3,?,?,?,'hs_cccccccccccccccccccccccccc')`,
      ).run(
        'a'.repeat(64),
        clock - 7_200_000,
        clock - 3_600_000,
        clock - 3_600_000,
      )
      db.prepare(
        "INSERT INTO test_machine_output(machine,seq,at,data) VALUES('tm-aaaaaaaaaa',1,?,'one\n'),('tm-aaaaaaaaaa',2,?,'two\n')",
      ).run(clock - 7_000_000, clock - 6_900_000)
      const status = await master.backups.backup()
      assert.equal(status.backedUp, true, JSON.stringify(status))
      const target = path.join(c.root, 'restored-machines.sqlite')
      await restoreBackup({
        repository: bare,
        branch: 'backups',
        key: master.backups.keyText(),
        target,
        scratch: path.join(c.root, 'restore-machines-scratch'),
      })
      const restored = new MasterDatabase(new DatabaseSync(target))
      try {
        for (const table of ['test_machines', 'test_machine_output']) {
          assert.deepEqual(rowsOf(restored.db, table), rowsOf(db, table), table)
          assert(rowsOf(restored.db, table).length > 0, table)
        }
        assert.equal(
          restored.db
            .prepare(
              "SELECT holder FROM test_machines WHERE id='tm-aaaaaaaaaa'",
            )
            .get()?.holder,
          `hs_${'c'.repeat(26)}`,
        )
      } finally {
        restored.db.close()
      }
    })

    it('U13.22q the SSH CA is saved only once the backup holding it is pushed, and nothing is saved when the push fails', async () => {
      await quiet()
      const master = c.master.master!
      const db = master.database.db
      // Start from no CA, as a master that never issued a certificate.
      db.prepare("DELETE FROM settings WHERE area='sshCa'").run()
      const pushes = commits()
      renameSync(bare, `${bare}.away`)
      try {
        await assert.rejects(master.sshCa.ensure(), (error: Error) => {
          assert.equal(error.constructor.name, 'BackupFailed')
          return true
        })
      } finally {
        renameSync(`${bare}.away`, bare)
      }
      assert.equal(master.sshCa.stored(), undefined, 'saved without its push')
      assert.equal(commits(), pushes)
      await quiet()
      const before = commits()
      const ca = await master.sshCa.ensure()
      assert.equal(commits(), before + 1)
      const snapshot = pushedSnapshot()
      try {
        const pushed = JSON.parse(
          (
            snapshot
              .prepare("SELECT value FROM settings WHERE area='sshCa'")
              .get() as { value: string }
          ).value,
        )
        assert.deepEqual(pushed, ca)
        assert(
          snapshot
            .prepare("SELECT 1 FROM audit WHERE action='sshCa.create'")
            .get() != null,
          'the push holds its audit row',
        )
      } finally {
        snapshot.close()
      }
      assert.deepEqual(master.sshCa.stored(), ca)
      assert.equal(
        master.notices().some((notice) => notice.includes('SSH CA')),
        false,
      )
    })

    it('U13.22r a certificate issue backs up within the debounce; ssh.session and testMachine.* rows do not mark an edit', async () => {
      await quiet()
      const master = c.master.master!
      clock += 120_000
      master.database.audit(localOperator, 'ssh.session', 'tm-aaaaaaaaaa')
      master.database.audit(
        localOperator,
        'testMachine.create',
        'tm-aaaaaaaaaa',
      )
      master.database.audit(
        localOperator,
        'testMachine.destroy',
        'tm-aaaaaaaaaa',
      )
      assert.equal(live().length, 0, 'an hourly-state row scheduled a backup')
      const pushes = commits()
      const pair = sshKeyPair()
      const issued = await master.sshCa.issue({
        actor: localOperator,
        machine: 'tm-bbbbbbbbbb',
        publicKey: pair.public,
        hours: 24,
      })
      assert.equal(live().length, 1)
      assert.equal(live()[0]!.ms, 0, 'at once')
      await fire(live()[0]!)
      assert.equal(runs().at(-1)!.status, 'succeeded')
      assert.equal(commits(), pushes + 1)
      const snapshot = pushedSnapshot()
      try {
        assert.equal(
          (
            snapshot
              .prepare('SELECT machine FROM ssh_certificates WHERE serial=?')
              .get(issued.serial) as { machine: string }
          ).machine,
          'tm-bbbbbbbbbb',
        )
      } finally {
        snapshot.close()
      }
    })

    it('U13.22s a restore keeps the certificates, the testMachines, sshCa and cluster settings with sshCertHours', async () => {
      await quiet()
      const master = c.master.master!
      const db = master.database.db
      await master.settings.set(localOperator, 'cluster', {
        offlineGraceHours: 36,
        sshCertHours: 48,
      })
      await master.settings.set(localOperator, 'testMachines', {
        maxTtlMinutes: 900,
      })
      const status = await master.backups.backup()
      assert.equal(status.backedUp, true, JSON.stringify(status))
      const target = path.join(c.root, 'restored-ssh.sqlite')
      await restoreBackup({
        repository: bare,
        branch: 'backups',
        key: master.backups.keyText(),
        target,
        scratch: path.join(c.root, 'restore-ssh-scratch'),
      })
      const restored = new MasterDatabase(new DatabaseSync(target))
      try {
        assert.deepEqual(
          rowsOf(restored.db, 'ssh_certificates'),
          rowsOf(db, 'ssh_certificates'),
        )
        assert(rowsOf(restored.db, 'ssh_certificates').length >= 2)
        const value = (area: string): unknown =>
          JSON.parse(
            (
              restored.db
                .prepare('SELECT value FROM settings WHERE area=?')
                .get(area) as { value: string }
            ).value,
          )
        assert.deepEqual(value('cluster'), {
          offlineGraceHours: 36,
          sshCertHours: 48,
        })
        assert.deepEqual(value('testMachines'), { maxTtlMinutes: 900 })
        assert.deepEqual(value('sshCa'), master.sshCa.stored())
      } finally {
        restored.db.close()
      }
    })

    it('U13.22t (U4.6) a restore keeps the addressPairs pool, its labels and the address_assignments rows; an import or a labels change backs up within the debounce, claims and releases do not', async () => {
      await quiet()
      const master = c.master.master!
      // The reaper's real 30 s tick would close the claim below, for a
      // machine that does not exist, between the snapshot and the comparison.
      await master.reaper.stop()
      try {
        await addressPairsRestore(master)
      } finally {
        master.reaper.start()
      }
    })

    const addressPairsRestore = async (
      master: NonNullable<Cluster['master']['master']>,
    ): Promise<void> => {
      const db = master.database.db
      assert(SETTINGS_AREAS.includes('addressPairs'))
      assert(HOURLY.includes('address_assignments'))
      const pool = {
        pairs: [
          POOL_PAIR,
          {
            ...POOL_PAIR,
            name: 'pair-2.example.com',
            ip: '203.0.113.11',
            label: 'pair-2',
            recordId: '2',
            labels: ['slice-a', 'ci:e2e'],
          },
        ],
      }
      storeSetting(db, 'addressPairs', pool, localOperator, clock)
      db.prepare(
        "INSERT INTO address_assignments(name,ip,account,machine,droplet,state,claimed_by,via,created_at,assigned_at) VALUES('pair-1.example.com','203.0.113.10','do-a','tm-aaaaaaaaaa','101','assigned','key:k1','request',?,?)",
      ).run(clock, clock)
      db.prepare(
        "INSERT INTO address_assignments(name,ip,account,machine,droplet,state,claimed_by,via,created_at,released_at,release_via) VALUES('pair-2.example.com','203.0.113.11','do-a',NULL,'202','released','master reconcile','reconcile',?,?,'reconcile')",
      ).run(clock - 60_000, clock)
      clock += 120_000
      master.database.audit(
        localOperator,
        'addressPair.claim',
        'pair-1.example.com tm-aaaaaaaaaa',
      )
      master.database.audit(
        localOperator,
        'addressPair.release',
        'pair-1.example.com tm-aaaaaaaaaa',
      )
      master.database.audit(
        localOperator,
        'addressPair.detach',
        'pair-1.example.com tm-aaaaaaaaaa',
      )
      master.database.audit(
        localOperator,
        'testMachine.replace',
        'tm-aaaaaaaaaa',
      )
      master.database.audit(localOperator, 'addressPair.dnsFix', 'pair-1')
      assert.equal(
        live().length,
        0,
        'a claim, release, detach or replacement scheduled a backup',
      )
      master.database.audit(
        localOperator,
        'addressPair.import',
        'pair-2.example.com',
      )
      assert.equal(live().length, 1, 'an import is a settings edit')
      let edited = 0
      const count = (): void => {
        edited++
      }
      master.database.edits.add(count)
      master.database.audit(
        localOperator,
        'addressPair.labels',
        'pair-2.example.com',
      )
      master.database.edits.delete(count)
      assert.equal(edited, 1, 'a labels change is a settings edit')
      assert.equal(live().length, 1, 'a labels change joins the debounce')
      await fire(live()[0]!)
      assert.equal(runs().at(-1)!.status, 'succeeded')
      const target = path.join(c.root, 'restored-pairs.sqlite')
      await restoreBackup({
        repository: bare,
        branch: 'backups',
        key: master.backups.keyText(),
        target,
        scratch: path.join(c.root, 'restore-pairs-scratch'),
      })
      const restored = new MasterDatabase(new DatabaseSync(target))
      try {
        assert.deepEqual(
          JSON.parse(
            (
              restored.db
                .prepare("SELECT value FROM settings WHERE area='addressPairs'")
                .get() as { value: string }
            ).value,
          ),
          pool,
        )
        assert.deepEqual(
          rowsOf(restored.db, 'address_assignments'),
          rowsOf(db, 'address_assignments'),
        )
        assert.equal(rowsOf(restored.db, 'address_assignments').length, 2)
      } finally {
        restored.db.close()
      }
    }

    it('U13.22z an aws account and cloud.deviceFarm come back from a backup, the secret access key intact; Device Farm sessions are hourly history', async () => {
      const master = c.master.master!
      const db = master.database.db
      assert.equal(master.cloudAccounts.get('df')?.key, AWS_SECRET)
      assert.equal(master.deviceFarmSetting().account, 'df')
      db.prepare(
        "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,released_at,metered_minutes,total_minutes,price_per_minute) VALUES('arn:coverage','df','df-0000abcd','Google Pixel 8','ANDROID',?,?,3,3,0.17)",
      ).run(clock - 180_000, clock)
      const status = await master.backups.backup()
      assert.equal(status.backedUp, true, JSON.stringify(status))
      const target = path.join(c.root, 'restored-q.sqlite')
      await restoreBackup({
        repository: bare,
        branch: 'backups',
        key: master.backups.keyText(),
        target,
        scratch: path.join(c.root, 'restore-scratch-q'),
      })
      const restored = new MasterDatabase(new DatabaseSync(target))
      try {
        const value = (area: string): Record<string, unknown> =>
          JSON.parse(
            (
              restored.db
                .prepare('SELECT value FROM settings WHERE area=?')
                .get(area) as { value: string }
            ).value,
          ) as Record<string, unknown>
        const df = (
          value('cloudAccounts').accounts as Array<Record<string, unknown>>
        ).find((account) => account.id === 'df')
        assert.deepEqual(df, {
          id: 'df',
          name: 'Device Farm',
          provider: 'aws',
          key: AWS_SECRET,
          adminKeyed: true,
          accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
          region: 'us-west-2',
          deviceFarmProject: 'mason-coverage',
        })
        assert.deepEqual(value('cloud').deviceFarm, master.deviceFarmSetting())
        assert.deepEqual(
          {
            ...restored.db
              .prepare(
                "SELECT ref,account,metered_minutes FROM device_farm_sessions WHERE ref='arn:coverage'",
              )
              .get(),
          },
          { ref: 'arn:coverage', account: 'df', metered_minutes: 3 },
        )
      } finally {
        restored.db.close()
      }
    })

    it('U13.23c the node device configuration tables are configuration, and its settings areas are listed', () => {
      for (const table of ['node_devices', 'node_engines'])
        assert(CONFIGURATION.includes(table), table)
      for (const area of ['testDevices', 'testSecrets'])
        assert(SETTINGS_AREAS.includes(area), area)
      assert(
        c.master.master!.settings.names().includes('testSecrets'),
        'registered',
      )
    })

    it('U13.23d a node device change backs up within the debounce, with its audit row', async () => {
      await quiet()
      const master = c.master.master!
      const fingerprint = c.fingerprint('w1')
      const pushes = commits()
      clock += 120_000
      master.nodeDevices.put(localOperator, fingerprint, 'mock-r', {
        name: 'Debounced phone',
      })
      assert.equal(live().length, 1)
      assert.equal(live()[0]!.ms, 0, 'at once')
      await fire(live()[0]!)
      assert.equal(runs().at(-1)!.status, 'succeeded')
      assert.equal(commits(), pushes + 1)
      const snapshot = pushedSnapshot()
      try {
        assert.deepEqual(
          {
            ...snapshot
              .prepare(
                "SELECT name FROM node_devices WHERE node=? AND device='mock-r'",
              )
              .get(fingerprint),
          },
          { name: 'Debounced phone' },
        )
        assert(
          snapshot
            .prepare(
              "SELECT 1 FROM audit WHERE action='testDevices.config' AND target=?",
            )
            .get(`${fingerprint}/mock-r`) != null,
        )
      } finally {
        snapshot.close()
      }
    })

    it('U13.23e a restored master pushes each node the configuration it pushed before the backup', async () => {
      await quiet()
      const master = c.master.master!
      const fingerprint = c.fingerprint('w1')
      master.nodeDevices.replace(localOperator, fingerprint, {
        devices: [
          {
            id: 'mock-1',
            name: 'Restored phone',
            capabilities: { a: 1 },
            autoRestart: false,
          },
          { id: 'mock-2', description: 'Second', leaseMaxSeconds: 600 },
        ],
        engine: { adbPath: '/opt/adb' },
      })
      await master.settings.set(localOperator, 'testDevices', {
        leaseMaxMinutes: 90,
        installAppHosts: ['builds.example.test'],
      })
      const withoutRevision = (config: { revision?: number }): unknown => {
        const { revision: _revision, ...rest } = config
        void _revision
        return rest
      }
      const before = withoutRevision(
        master.nodeDevices.configFor(fingerprint, 0),
      )
      const status = await master.backups.backup()
      assert.equal(status.backedUp, true, JSON.stringify(status))
      const target = path.join(c.root, `nodes-restored-${Math.random()}.sqlite`)
      await restoreBackup({
        repository: bare,
        branch: 'backups',
        key: master.backups.keyText(),
        target,
        scratch: path.join(c.root, 'restore-scratch'),
      })
      const restored = new MasterDatabase(new DatabaseSync(target))
      try {
        const settings = new Settings(restored)
        settings.register('testDevices', testDevicesArea({ teams: () => [] }))
        settings.register('testSecrets', testSecretsArea())
        const record = master.registry.get(fingerprint)!
        const pushed: unknown[] = []
        const link = {
          closed: false,
          peer: { fingerprint, version: record.version },
          request: async (
            method: string,
            params: unknown,
          ): Promise<unknown> => {
            if (method === 'testDevices.seed') return { seed: null }
            pushed.push(params)
            return { revision: 1, appliedAt: 1 }
          },
        }
        const registry = Object.assign(new EventEmitter(), {
          get: (fp: string): typeof record | undefined =>
            fp === fingerprint ? record : undefined,
          link: (fp: string): typeof link | undefined =>
            fp === fingerprint ? link : undefined,
        })
        const devices = new NodeDevices({
          master: restored,
          registry: registry as unknown as NodeRegistry,
          settings,
          fingerprint: c.master.identity.fingerprint,
          own: (): { name: string } => ({ name: 'restored' }),
          log: (): undefined => undefined,
        })
        await devices.linkUp(fingerprint, link as unknown as Link)
        assert.equal(pushed.length, 1)
        assert.deepEqual(
          withoutRevision(pushed[0] as { revision: number }),
          before,
        )
        devices.stop()
      } finally {
        restored.db.close()
      }
    })

    it('U13.22y a node removal’s revocation is in the backup that follows it', async () => {
      const master = c.master.master!
      await c.startWorker({ name: 'w9' })
      const fingerprint = c.fingerprint('w9')
      await c.until(
        () => master.mesh.latest(fingerprint),
        10_000,
        'w9 certified',
      )
      await quiet()
      const pushes = commits()
      clock += 120_000
      master.registry.remove(fingerprint)
      assert.equal(live().length, 1)
      assert.equal(live()[0]!.ms, 0, 'at once')
      await fire(live()[0]!)
      assert.equal(runs().at(-1)!.status, 'succeeded')
      assert.equal(commits(), pushes + 1)
      const snapshot = pushedSnapshot()
      try {
        const rows = snapshot
          .prepare(
            'SELECT revoked_at FROM mesh_certificates WHERE node_fingerprint=?',
          )
          .all(fingerprint) as Array<{ revoked_at: number | null }>
        assert(rows.length > 0)
        for (const row of rows) assert.notEqual(row.revoked_at, null)
        assert.equal(
          (
            snapshot
              .prepare('SELECT removed FROM nodes WHERE fingerprint=?')
              .get(fingerprint) as { removed: number }
          ).removed,
          1,
        )
      } finally {
        snapshot.close()
      }
      await c.stopWorker('w9')
    })

    it('U13.22u testSnapshot.* rows do not mark an edit, and a real edit still does', async () => {
      await quiet()
      const master = c.master.master!
      clock += 120_000
      master.database.audit(
        localOperator,
        'testSnapshot.create',
        'ts-aaaaaaaaaa',
      )
      master.database.audit(
        localOperator,
        'testSnapshot.delete',
        'ts-aaaaaaaaaa',
      )
      master.database.audit(localOperator, 'testSnapshot.use', 'ts-aaaaaaaaaa')
      master.database.audit(
        localOperator,
        'testSnapshot.transfer',
        'ts-aaaaaaaaaa',
      )
      assert.equal(live().length, 0, 'a snapshot row scheduled a backup')
      await master.settings.set(localOperator, 'testMachines', {
        snapshotTtlHours: 72,
      })
      assert.equal(live().length, 1, 'a settings edit scheduled no backup')
      await fire(live()[0]!)
    })

    it('U13.22v U5.8 a restore keeps snapshot rows, restore rows, transfer rows and testMachines.snapshotTtlHours', async () => {
      await quiet()
      const master = c.master.master!
      const db = master.database.db
      db.prepare(
        `INSERT INTO test_snapshots(id,name,machine,creator,creator_account,provider,account,provider_id,provider_name,action_id,os,version,arch,size,region,regions,size_gb,min_disk_gb,mode,prior_state,state,ttl_hours,created_at,completed_at,expires_at)
         VALUES('ts-aaaaaaaaaa','backup-one','tm-aaaaaaaaaa','key:k1',NULL,'digitalocean','do-test','1234','mason-tm-m0-ts-aaaaaaaaaa','2701','ubuntu','24.04','x64','s-1vcpu-1gb','nyc3','["nyc3"]',2.5,25,'stop','ready','available',48,?,?,?)`,
      ).run(clock - 7_200_000, clock - 7_000_000, clock + 3_600_000)
      db.prepare(
        `INSERT INTO test_restores(machine,snapshot,actor,prior_state,action_id,state,started_at,ended_at)
         VALUES('tm-aaaaaaaaaa','ts-aaaaaaaaaa','key:k1','ready','2702','done',?,?)`,
      ).run(clock - 3_600_000, clock - 3_500_000)
      db.prepare(
        `INSERT INTO test_snapshot_transfers(snapshot,region,actor,action_id,state,started_at,ended_at)
         VALUES('ts-aaaaaaaaaa','sfo3','key:k1','2703','done',?,?)`,
      ).run(clock - 3_400_000, clock - 3_300_000)
      await master.settings.set(localOperator, 'testMachines', {
        snapshotTtlHours: 240,
      })
      const status = await master.backups.backup()
      assert.equal(status.backedUp, true, JSON.stringify(status))
      const target = path.join(c.root, 'restored-snapshots.sqlite')
      await restoreBackup({
        repository: bare,
        branch: 'backups',
        key: master.backups.keyText(),
        target,
        scratch: path.join(c.root, 'restore-snapshots-scratch'),
      })
      const restored = new MasterDatabase(new DatabaseSync(target))
      try {
        for (const table of [
          'test_snapshots',
          'test_restores',
          'test_snapshot_transfers',
        ]) {
          assert.deepEqual(rowsOf(restored.db, table), rowsOf(db, table), table)
          assert(rowsOf(restored.db, table).length > 0, table)
        }
        assert.deepEqual(
          JSON.parse(
            (
              restored.db
                .prepare("SELECT value FROM settings WHERE area='testMachines'")
                .get() as { value: string }
            ).value,
          ),
          { snapshotTtlHours: 240 },
        )
      } finally {
        restored.db.close()
      }
    })

    it('U13.23a no log table and no logs.sqlite is in a backup, and a restore leaves the new master’s logs.sqlite empty', async () => {
      await quiet()
      const master = c.master.master!
      const logs = c.master.logOutbox.db
      const now = Date.now()
      logs
        .prepare(
          `INSERT INTO device_commands(id,at,node,device_id,device_model,platform,principal,kind,name,args,result,duration_ms)
           VALUES ('coverage:1',?,'m','mock-1@m','','mock','key:1','command','tapOn','{}','ok',1)`,
        )
        .run(now)
      logs
        .prepare(
          `INSERT INTO ssh_sessions(id,node,principal,machine,transport,start,bytes_in,bytes_out,forwards)
           VALUES ('coverage-session','m','key:1','mac-1','websocket',?,0,0,'[]')`,
        )
        .run(now)
      logs
        .prepare(
          "INSERT INTO log_outbox(stream,id,at,data) VALUES ('device_command','coverage:2',?,'{}')",
        )
        .run(now)
      for (const table of LOG_TABLES)
        assert(
          (
            logs.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
              n: number
            }
          ).n > 0,
          table,
        )
      // A change to master.sqlite, so the backup pushes a new snapshot.
      master.database.db
        .prepare(
          "UPDATE accounts SET name='Logs-Coverage-Marker' WHERE id=(SELECT MIN(id) FROM accounts)",
        )
        .run()
      const status = await master.backups.backup()
      assert.equal(status.backedUp, true, JSON.stringify(status))
      const snapshot = pushedSnapshot()
      try {
        assert(
          snapshot
            .prepare("SELECT 1 FROM accounts WHERE name='Logs-Coverage-Marker'")
            .get() != null,
          'the snapshot is this backup',
        )
        assert.deepEqual(
          LOG_TABLES.filter((table) => tablesOf(snapshot).includes(table)),
          [],
        )
      } finally {
        snapshot.close()
      }
      const files = execFileSync(
        'git',
        ['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'backups'],
        { encoding: 'utf8' },
      )
        .split('\n')
        .filter((name) => name !== '')
      assert(files.length > 0)
      assert.deepEqual(
        files.filter((name) => /logs|outbox|device_commands/i.test(name)),
        [],
      )
      // Restored into a fresh master: its logs.sqlite is its own, and empty.
      const fresh = path.join(c.root, 'logs-restored')
      mkdirSync(fresh, { recursive: true })
      await restoreBackup({
        repository: bare,
        branch: 'backups',
        key: master.backups.keyText(),
        target: path.join(fresh, 'master.sqlite'),
        scratch: path.join(c.root, 'logs-restore-scratch'),
      })
      const restored = new DatabaseSync(path.join(fresh, 'master.sqlite'))
      const restoredLogs = openLogsDb(fresh, 'master')
      try {
        assert.deepEqual(
          LOG_TABLES.filter((table) => tablesOf(restored).includes(table)),
          [],
        )
        for (const table of LOG_TABLES)
          assert.equal(
            (
              restoredLogs
                .prepare(`SELECT count(*) AS n FROM ${table}`)
                .get() as { n: number }
            ).n,
            0,
            table,
          )
      } finally {
        restored.close()
        restoredLogs.close()
      }
    })

    it('U13.23b a master connected to OpenSearch backs up its logShipping area, password included; the restore has it, and the snapshot no log table', async () => {
      const master = c.master.master!
      const fake = new FakeOpenSearch()
      await fake.start()
      try {
        await master.settings.set(localOperator, 'logShipping', {
          store: 'opensearch',
          url: fake.url,
          username: fake.username,
          password: fake.password,
          caCertificate: fake.ca,
          retentionDays: 45,
        })
        await master.logShipping.idle()
        assert.equal(master.logShipping.status().switch?.phase, 'done')
        const status = await master.backups.backup()
        assert.equal(status.backedUp, true, JSON.stringify(status))
        const target = path.join(c.root, 'restored-logShipping.sqlite')
        await restoreBackup({
          repository: bare,
          branch: 'backups',
          key: master.backups.keyText(),
          target,
          scratch: path.join(c.root, 'restore-logShipping-scratch'),
        })
        const restored = new MasterDatabase(new DatabaseSync(target))
        try {
          const row = restored.db
            .prepare("SELECT value FROM settings WHERE area='logShipping'")
            .get() as { value: string }
          const value = JSON.parse(row.value) as Record<string, unknown>
          assert.deepEqual(value, master.settings.value('logShipping'))
          assert.equal(value.password, fake.password)
          assert.equal(value.retentionDays, 45)
          const settings = new Settings(restored)
          settings.register(
            'logShipping',
            new LogShipping({
              host: detachedLogHost(),
              setting: (): Record<string, unknown> | undefined =>
                settings.value('logShipping'),
            }).area(),
          )
          const view = settings.get(localOperator, 'logShipping')
          assert.deepEqual(view.password, { set: true })
          assert.equal(view.url, fake.url)
          assert.equal(view.store, 'opensearch')
          assert.deepEqual(
            LOG_TABLES.filter((table) => tablesOf(restored.db).includes(table)),
            [],
          )
        } finally {
          restored.db.close()
        }
        await master.settings.set(localOperator, 'logShipping', {
          store: 'local',
        })
        await master.logShipping.idle()
        assert.equal(master.logShipping.status().systemSource, 'link')
      } finally {
        await fake.close()
      }
    })
  })
})
