import assert from 'node:assert/strict'
import {
  readdirSync,
  readFileSync,
  statSync,
  existsSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
} from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { after, afterEach, before, beforeEach, describe, it } from 'mocha'
import ssh2 from 'ssh2'
import { clientPasswordHash } from '../auth/passwordKdf.js'
import {
  clientParameters,
  DEFAULT_PASSWORD_COSTS,
} from '../auth/passwordProtocol.js'
import { pinnedFetch } from '../node/pinnedFetch.js'
import { controlRequest } from '../node/control.js'
import { nodeMain, type MainIO } from '../node/main.js'
import { startNode, statusFromFiles, type RunningNode } from '../node/serve.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { deploymentFixture } from '../test/deployment.js'
import { fakeSigningCertificate } from '../test/fakeAppleConnect.js'
import { FakeCloud } from '../test/fakeCloud.js'
import { FakeMachines } from '../test/relayRig.js'
import { certAuth, run } from '../test/ssh2ProxyClient.js'
import { sshKeyPair } from './relay/onward.js'
import { certKey } from './relay/sshCert.js'
import { FakeSpaces } from '../test/fakeSpaces.js'
import { quietMac } from '../test/fakeMac.js'
import { createFirstAdmin } from '../setup/setup.js'
import { withStoppedMaster } from '../setup/cli.js'
import { backupArea } from './backup.js'
import { MasterDatabase } from './database.js'
import { importDeployment, ImportRefused } from './import.js'
import { Changes } from './changes.js'
import { digestMatches, keyDigest, MasterKeys, tokenLookup } from './keys.js'
import { People } from './people.js'
import {
  decoyParameters,
  passwordMatches,
  readPasswordRecord,
} from './passwords.js'
import { clusterArea, hostArea } from './hostSettings.js'
import { localOperator } from './roles.js'
import { migrateMaster, MASTER_SCHEMA } from './schema.js'
import { nomacKey, type Master } from './runtime.js'
import {
  EXISTING_MASTER_WORKER,
  NEW_MASTER_WORKER,
  type LocalWorkerDefaults,
  type NodeRecord,
} from './nodes.js'
import { Link } from '../link/link.js'
import { memoryPair } from '../link/wire.js'
import { clearSetting, keepSecret, Settings } from './settings.js'

let root: string
// API responses are read field by field in assertions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any
const quiet = (): void => undefined

async function master(
  name = 'm',
  extra: Partial<Parameters<typeof startNode>[0]> = {},
): Promise<RunningNode> {
  return await startNode(
    {
      role: 'master',
      data: path.join(root, name),
      port: 0,
      listen: '127.0.0.1',
      heartbeatMs: 0,
      ...extra,
    },
    quiet,
  )
}
async function setupRequest(
  username = 'paul',
  password = 'Correct-Horse-9',
  apiKey = true,
): Promise<Record<string, unknown>> {
  const parameters = clientParameters('0f'.repeat(16), DEFAULT_PASSWORD_COSTS)
  return {
    username,
    clientHash: await clientPasswordHash(password, parameters),
    clientParameters: parameters,
    apiKey,
  }
}
function io(
  extra: Partial<MainIO> = {},
): MainIO & { lines: string[]; errors: string[] } {
  const lines: string[] = []
  const errors: string[] = []
  return {
    lines,
    errors,
    out: (line) => lines.push(line),
    err: (line) => errors.push(line),
    system: (): never => {
      throw new Error('unused')
    },
    stopped: async () => undefined,
    program: () => [],
    passwordCosts: DEFAULT_PASSWORD_COSTS,
    ...extra,
  }
}
/** Calls the master's API with a bearer key, trusting it by pin. */
async function api(
  node: RunningNode,
  method: string,
  route: string,
  key?: string,
  body?: unknown,
): Promise<{ status: number; json: Json }> {
  const response = await pinnedFetch(
    node.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') + route,
    {
      method,
      headers: {
        ...(key == null ? {} : { Authorization: `Bearer ${key}` }),
        ...(body == null ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body == null ? {} : { body: JSON.stringify(body) }),
    },
    node.identity.pin,
  )
  const text = await response.text()
  return {
    status: response.status,
    json: text === '' ? null : JSON.parse(text),
  }
}

describe('Master database, setup and import', function () {
  this.timeout(60000)
  beforeEach(() => {
    process.umask(0o077)
    root = mkdtempSync(path.join(process.env.MASON_TEST_ROOT!, 'master-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('creates and migrates the schema idempotently and refuses a newer one', () => {
    const db = new DatabaseSync(path.join(root, 'm.sqlite'), {
      enableForeignKeyConstraints: true,
    })
    migrateMaster(db)
    migrateMaster(db)
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as { value: string }
      ).value,
      String(MASTER_SCHEMA),
    )
    assert.equal(
      (db.prepare('PRAGMA user_version').get() as { user_version: number })
        .user_version,
      9,
    )
    for (const table of [
      'accounts',
      'account_emails',
      'groups',
      'group_apps',
      'group_members',
      'api_keys',
      'projects',
      'project_apps',
      'project_secrets',
      'secret_audit',
      'branch_rules',
      'settings',
      'change_log',
      'nodes',
      'builds',
      'devices',
    ])
      assert(
        db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
          .get(table) != null,
        table,
      )
    db.prepare("UPDATE meta SET value='99' WHERE key='master_schema'").run()
    assert.throws(() => migrateMaster(db), /newer Mason/)
    db.close()
    const newer = new DatabaseSync(path.join(root, 'n.sqlite'))
    newer.exec('PRAGMA user_version=10')
    assert.throws(() => migrateMaster(newer), /newer Mason/)
    newer.close()
  })

  it('migration 51 adds conditioners to a schema 50 database, keeping its nodes', () => {
    const db = new DatabaseSync(path.join(root, 'udm.sqlite'))
    migrateMaster(db)
    db.exec(`DROP TABLE conditioners;
      INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at) VALUES('fp','pk','ch','worker','127.0.0.1',1,'w1',0);
      UPDATE meta SET value='50' WHERE key='master_schema';`)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 51)
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as { value: string }
      ).value,
      String(MASTER_SCHEMA),
    )
    assert.deepEqual(
      db
        .prepare('PRAGMA table_info(conditioners)')
        .all()
        .map((column) => column.name),
      [
        'id',
        'name',
        'host',
        'port',
        'cert_hash',
        'root_key',
        'version',
        'interfaces',
        'added_at',
        'last_seen',
        'last_error',
        'removed',
      ],
    )
    assert.equal(
      (db.prepare('SELECT name FROM nodes').get() as { name: string }).name,
      'w1',
    )
    db.exec(
      "INSERT INTO conditioners(name,host,port,cert_hash,root_key,added_at) VALUES('UDM','10.10.7.1',10443,'h','k',0)",
    )
    assert.throws(
      () =>
        db.exec(
          "INSERT INTO conditioners(name,host,port,cert_hash,root_key,added_at) VALUES('UDM','10.10.7.1',0,'h','k',0)",
        ),
      /CHECK/,
    )
    db.close()
  })

  it('migration 52 indexes pool machines by node, so a lookup by fingerprint does not scan the table', () => {
    const db = new DatabaseSync(path.join(root, 'fingerprint.sqlite'))
    migrateMaster(db)
    db.exec(`DROP INDEX cloud_machines_fingerprint;
      UPDATE meta SET value='51' WHERE key='master_schema';`)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 52)
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT 1 FROM cloud_machines WHERE fingerprint=? AND state<>'destroyed'",
      )
      .all('fp') as Array<{ detail: string }>
    assert.ok(
      plan.some((step) => step.detail.includes('cloud_machines_fingerprint')),
      JSON.stringify(plan),
    )
    db.close()
  })

  it('migration 62 numbers each test machine’s attempt from 1, and replays over a database that has the column', () => {
    const db = new DatabaseSync(path.join(root, 'attempt.sqlite'))
    migrateMaster(db)
    db.exec(`ALTER TABLE test_machines DROP COLUMN attempt;
      INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,created_at,expires_at)
        VALUES('tm-aaaaaaaaaa','key:k1','p','[]','{}','ubuntu','24.04','x64','fixture','nyc3','s',1,1,1,0,'{}','inbound','k','k','ready',0,1);
      UPDATE meta SET value='61' WHERE key='master_schema';`)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 62)
    const attempts = (): number[] =>
      (
        db
          .prepare('SELECT attempt FROM test_machines ORDER BY id')
          .all() as Array<{ attempt: number }>
      ).map((row) => row.attempt)
    // A machine from before is on its first attempt.
    assert.deepEqual(attempts(), [1])
    db.exec("UPDATE test_machines SET attempt=2 WHERE id='tm-aaaaaaaaaa'")
    // Replaying from 61 keeps the column and its values.
    db.exec("UPDATE meta SET value='61' WHERE key='master_schema'")
    migrateMaster(db)
    assert.deepEqual(attempts(), [2])
    db.close()
  })

  it('migration 64 adds holder sessions, what nodes are owed and each machine’s holder, and replays over a database that has them', () => {
    const db = new DatabaseSync(path.join(root, 'holders.sqlite'))
    migrateMaster(db)
    db.exec(`DROP TABLE holders; DROP TABLE holder_unreached;
      DROP INDEX test_machines_holder;
      ALTER TABLE test_machines DROP COLUMN holder;
      UPDATE meta SET value='63' WHERE key='master_schema';`)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 64)
    db.exec(`INSERT INTO holders(id,sub,started_at,last_seen_at) VALUES('hs_1','key:1',0,1);
      INSERT INTO holder_unreached VALUES('w1','hs_1',1);`)
    assert.throws(
      () => db.exec("UPDATE holders SET ended_via='other'"),
      /CHECK constraint/,
    )
    assert.throws(
      () => db.exec("INSERT INTO holder_unreached VALUES('w1','hs_1',2)"),
      /UNIQUE/,
    )
    assert.equal(db.prepare('SELECT holder FROM test_machines').all().length, 0)
    // Replaying from 63 keeps the tables and their rows.
    db.exec("UPDATE meta SET value='63' WHERE key='master_schema'")
    migrateMaster(db)
    assert.equal(db.prepare('SELECT count(*) n FROM holders').get()?.n, 1)
    db.close()
  })

  it('migration 66 adds what runs say of their commits and what GitHub is to show, and replays over a database that has them', () => {
    const db = new DatabaseSync(path.join(root, 'statuses.sqlite'))
    migrateMaster(db)
    db.exec(`DROP TABLE commit_results; DROP TABLE commit_statuses;
      UPDATE meta SET value='65' WHERE key='master_schema';`)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 66)
    db.exec(`INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,created_at)
        VALUES(1,'app','App','https://github.com/example/app','pipeline',60,0);
      INSERT INTO commit_results VALUES(1,'c','mason/lint','r',0,'pending','d',0);
      INSERT INTO commit_statuses(project_id,commit_sha,context,run,state,description,changed_at)
        VALUES(1,'c','mason/lint','r','pending','d',0);`)
    assert.throws(
      () => db.exec("UPDATE commit_statuses SET state='passed'"),
      /CHECK constraint/,
    )
    // Replaying from 65 keeps the tables and their rows, which go with their project.
    db.exec("UPDATE meta SET value='65' WHERE key='master_schema'")
    migrateMaster(db)
    const rows = (): unknown[] =>
      ['commit_results', 'commit_statuses'].map(
        (table) => db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n,
      )
    assert.deepEqual(rows(), [1, 1])
    db.exec('PRAGMA foreign_keys=ON; DELETE FROM projects')
    assert.deepEqual(rows(), [0, 0])
    db.close()
  })

  it('migration 59 adds the browser pools’ probe records, one per pool, and replays over a database that has them', () => {
    const db = new DatabaseSync(path.join(root, 'probes.sqlite'))
    migrateMaster(db)
    db.exec(`DROP TABLE pool_browser_probes;
      UPDATE meta SET value='58' WHERE key='master_schema';`)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 59)
    const insert = db.prepare(
      'INSERT INTO pool_browser_probes(pool,image,size,supported,browser,at) VALUES(?,?,?,?,?,?)',
    )
    insert.run('web', 'ubuntu-24-04-x64', 's-1vcpu-2gb', '["generic"]', null, 1)
    // One record a pool.
    assert.throws(
      () => insert.run('web', 'debian-12-x64', 's', '[]', null, 2),
      /UNIQUE/,
    )
    // Strict: a time is a whole number.
    assert.throws(
      () => insert.run('gpu', 'i', 's', '[]', null, 'soon'),
      /cannot store TEXT value in INTEGER column/,
    )
    // Replaying from 58 keeps the table and its rows.
    db.exec("UPDATE meta SET value='58' WHERE key='master_schema'")
    migrateMaster(db)
    assert.deepEqual(
      db
        .prepare('SELECT pool, supported FROM pool_browser_probes')
        .all()
        .map((row) => ({ ...row })),
      [{ pool: 'web', supported: '["generic"]' }],
    )
    db.close()
  })

  it('migration 58 marks each pool machine a build machine, a browser pool’s machine 1, and replays over a database that has the column', () => {
    const db = new DatabaseSync(path.join(root, 'browsers.sqlite'))
    migrateMaster(db)
    db.exec(`ALTER TABLE cloud_machines DROP COLUMN browsers;
      INSERT INTO cloud_machines(pool,state,size,created_at) VALUES('linux','ready','s-1vcpu-1gb',0);
      UPDATE meta SET value='57' WHERE key='master_schema';`)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 58)
    const flags = (): number[] =>
      (
        db
          .prepare('SELECT browsers FROM cloud_machines ORDER BY id')
          .all() as Array<{
          browsers: number
        }>
      ).map((row) => row.browsers)
    // A machine from before is a build machine.
    assert.deepEqual(flags(), [0])
    db.exec(
      "INSERT INTO cloud_machines(pool,state,size,created_at,browsers) VALUES('web','ready','s-1vcpu-1gb',0,1)",
    )
    assert.deepEqual(flags(), [0, 1])
    assert.throws(
      () =>
        db.exec(
          "INSERT INTO cloud_machines(pool,state,size,created_at,browsers) VALUES('web','ready','s',0,2)",
        ),
      /CHECK/,
    )
    // Replaying from 57 keeps the column and its rows.
    db.exec("UPDATE meta SET value='57' WHERE key='master_schema'")
    migrateMaster(db)
    assert.deepEqual(flags(), [0, 1])
    db.close()
  })

  it('migration 53 records the base image of pool machines and their snapshots, and replays over a database that has it', () => {
    const db = new DatabaseSync(path.join(root, 'image.sqlite'))
    migrateMaster(db)
    db.exec(`ALTER TABLE cloud_machines DROP COLUMN image;
      ALTER TABLE cloud_snapshots DROP COLUMN image;
      UPDATE meta SET value='52' WHERE key='master_schema';`)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 53)
    const has = (table: string): boolean =>
      (
        db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
          name: string
        }>
      ).some((column) => column.name === 'image')
    assert(has('cloud_machines') && has('cloud_snapshots'))
    // Replaying from 52 keeps the columns.
    db.exec("UPDATE meta SET value='52' WHERE key='master_schema'")
    migrateMaster(db)
    assert(has('cloud_machines') && has('cloud_snapshots'))
    // A pool's live snapshots, and all live ones, are read through the
    // partial index, not the whole history.
    for (const query of [
      'SELECT id,provider_id FROM cloud_snapshots WHERE pool=? AND (account IS NULL OR account=?) AND deleted_at IS NULL AND (image IS NULL OR image=?) ORDER BY id DESC LIMIT 1',
      'SELECT id,pool,account,provider_id,image FROM cloud_snapshots WHERE deleted_at IS NULL',
    ]) {
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${query}`)
        .all(...Array.from(query.matchAll(/\?/g), () => 'x')) as Array<{
        detail: string
      }>
      assert.ok(
        plan.some((step) => step.detail.includes('cloud_snapshots_live')),
        JSON.stringify(plan),
      )
    }
    db.close()
  })

  it('migration 53 gives rows from before their pool’s image, and none to a gone pool’s', () => {
    const db = new DatabaseSync(path.join(root, 'image-backfill.sqlite'))
    migrateMaster(db)
    db.exec(`ALTER TABLE cloud_machines DROP COLUMN image;
      ALTER TABLE cloud_snapshots DROP COLUMN image;
      UPDATE meta SET value='52' WHERE key='master_schema';`)
    db.prepare(
      "INSERT INTO settings(area,value,updated_at,updated_by) VALUES('cloud',?,1,'test') ON CONFLICT(area) DO UPDATE SET value=excluded.value",
    ).run(
      JSON.stringify({
        pools: [{ name: 'linux', image: 'ubuntu-24-04-x64' }, { name: 'odd' }],
      }),
    )
    for (const pool of ['linux', 'gone']) {
      db.prepare(
        "INSERT INTO cloud_snapshots(pool,provider_id,size_gb,version,created_at) VALUES(?,?,1,'2.7.0',1)",
      ).run(pool, `snap-${pool}`)
      db.prepare(
        "INSERT INTO cloud_machines(pool,size,state,created_at) VALUES(?,'s-1vcpu-1gb','ready',1)",
      ).run(pool)
    }
    migrateMaster(db)
    for (const table of ['cloud_machines', 'cloud_snapshots'])
      assert.deepEqual(
        db
          .prepare(`SELECT pool,image FROM ${table} ORDER BY id`)
          .all()
          .map((row) => ({ ...row })),
        [
          { pool: 'linux', image: 'ubuntu-24-04-x64' },
          { pool: 'gone', image: null },
        ],
      )
    db.close()
  })

  it('migration 39 adds test_storage, with its index and state checks, to a schema 38 database', () => {
    const db = new DatabaseSync(path.join(root, 'ts.sqlite'))
    migrateMaster(db)
    db.exec(`DROP TABLE test_storage;
      UPDATE meta SET value='38' WHERE key='master_schema';`)
    migrateMaster(db)
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as { value: string }
      ).value,
      String(MASTER_SCHEMA),
    )
    assert.notEqual(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='index' AND name='test_storage_state' AND tbl_name='test_storage'",
        )
        .get(),
      undefined,
    )
    const insert = db.prepare(
      "INSERT INTO test_storage(name,account,region,endpoint,owner,owner_label,state,created_at,expires_at,delete_reason) VALUES(?,'do','sfo3','https://sfo3.digitaloceanspaces.com','account:1','Mona',?,1,2,?)",
    )
    insert.run('ok-space', 'ready', null)
    assert.throws(() => insert.run('odd-state', 'lost', null), /CHECK/)
    assert.throws(() => insert.run('odd-reason', 'deleted', 'bored'), /CHECK/)
    db.close()
  })

  it('migration 34 turns every address into a plain email of its person, collisions resolved and audited', () => {
    const db = new DatabaseSync(path.join(root, 'e.sqlite'), {
      enableForeignKeyConstraints: true,
    })
    migrateMaster(db)
    // Back to schema 33, with the address table it had.
    db.exec(`DROP TABLE account_emails;
      CREATE TABLE account_addresses (
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        method TEXT NOT NULL, email TEXT NOT NULL,
        PRIMARY KEY(account_id, method), UNIQUE(method, email)
      ) STRICT;
      UPDATE meta SET value='33' WHERE key='master_schema';`)
    const add = db.prepare(
      "INSERT INTO accounts(name,role,created_at) VALUES(?,'tester',0)",
    )
    const [ada, ben, cy, dee] = ['Ada', 'Ben', 'Cy', 'Dee'].map((name) =>
      Number(add.run(name).lastInsertRowid),
    ) as [number, number, number, number]
    const address = db.prepare(
      'INSERT INTO account_addresses(account_id,method,email) VALUES(?,?,?)',
    )
    // Ada: the same address any-method and for google, and one for okta.
    address.run(ada, '*', 'ada@example.test')
    address.run(ada, 'google', 'ada@example.test')
    address.run(ada, 'okta', 'ada@work.test')
    // Ben holds Ada's okta address for google: Ada keeps it (lower id).
    address.run(ben, 'google', 'ada@work.test')
    // Cy's any-method address beats Dee's, whatever the ids.
    address.run(dee, 'github', 'shared@example.test')
    address.run(cy, '*', 'shared@example.test')
    // Case variants under one method, which the old table allowed.
    address.run(cy, 'okta', 'Case@Example.test')
    address.run(dee, 'okta', 'case@example.test')
    migrateMaster(db)
    assert.deepEqual(
      db
        .prepare(
          'SELECT account_id,email,position,confirmed FROM account_emails ORDER BY account_id,position',
        )
        .all()
        .map((row) => [row.account_id, row.email, row.position, row.confirmed]),
      [
        [ada, 'ada@example.test', 0, 1],
        [ada, 'ada@work.test', 1, 1],
        [cy, 'shared@example.test', 0, 1],
        [cy, 'case@example.test', 1, 1],
      ],
    )
    assert.deepEqual(
      db
        .prepare(
          "SELECT target,via FROM audit WHERE action='person.email.dropped' ORDER BY id",
        )
        .all()
        .map((row) => [row.target, row.via]),
      [
        [`${ben} ada@work.test`, 'migration'],
        [`${dee} shared@example.test`, 'migration'],
        [`${dee} case@example.test`, 'migration'],
      ],
    )
    assert.equal(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='account_addresses'")
        .get(),
      undefined,
    )
    // Every person with an email goes to the host again.
    assert.deepEqual(
      db
        .prepare(
          "SELECT key FROM change_log WHERE entity='account' ORDER BY revision",
        )
        .all()
        .map((row) => Number(row.key)),
      [ada, cy],
    )
    // An empty table migrates to an empty one.
    db.exec(`DROP TABLE account_emails;
      CREATE TABLE account_addresses (
        account_id INTEGER NOT NULL, method TEXT NOT NULL, email TEXT NOT NULL
      ) STRICT;
      UPDATE meta SET value='33' WHERE key='master_schema';`)
    migrateMaster(db)
    assert.equal(
      (
        db.prepare('SELECT COUNT(*) n FROM account_emails').get() as {
          n: number
        }
      ).n,
      0,
    )
    db.close()
  })

  it('U1.1 schema 17 makes every known Space a storage location: the storage setting’s, and each cloud host’s', () => {
    const db = new DatabaseSync(path.join(root, 'locations.sqlite'))
    migrateMaster(db)
    db.exec(`DROP TABLE storage_locations;
    UPDATE meta SET value='16' WHERE key='master_schema';
    INSERT INTO cloud_hosts(name,account,provider,region,size,image,state,created_at,updated_at,space_bucket,space_region,space_key_id,space_secret,space_owned,space_key_owned,role)
      VALUES('h','do','digitalocean','sfo3','s','i','ready',1,2,'host-space','sfo3','HOSTKEY12345','host-secret-1',1,1,'host'),
            ('gone','do','digitalocean','sfo3','s','i','removed',1,2,'old-space','sfo3','OLDKEY123456','old-secret-12',1,1,'host');`)
    db.prepare(
      "INSERT INTO settings(area,value,updated_at,updated_by) VALUES('storage',?,1,'paul')",
    ).run(
      JSON.stringify({
        driver: 's3',
        s3: {
          endpoint: 'https://nyc3.digitaloceanspaces.com',
          bucket: 'made-space',
          region: 'nyc3',
          accessKeyId: 'MADEKEY12345',
          secretAccessKey: 'made-secret-1',
        },
        managed: { account: 'do', keyId: 'MADEKEY12345' },
      }),
    )
    migrateMaster(db)
    migrateMaster(db)
    assert.deepEqual(
      (
        db
          .prepare(
            'SELECT id,bucket,origin,bucket_owned,key_owned,account,key_id,host FROM storage_locations ORDER BY bucket',
          )
          .all() as object[]
      ).map((row) => ({ ...row })),
      [
        {
          id: 'space-host-space-sfo3.digitaloceanspaces.com',
          bucket: 'host-space',
          origin: 'host',
          bucket_owned: 1,
          key_owned: 1,
          account: 'do',
          key_id: 'HOSTKEY12345',
          host: 'h',
        },
        {
          id: 'space-made-space-nyc3.digitaloceanspaces.com',
          bucket: 'made-space',
          origin: 'made',
          bucket_owned: 1,
          key_owned: 1,
          account: 'do',
          key_id: 'MADEKEY12345',
          host: null,
        },
      ],
    )
    db.close()
  })

  it('U2.1 schema 15 keeps every cloud host and lets one be updating', () => {
    const db = new DatabaseSync(path.join(root, 'hosts.sqlite'))
    migrateMaster(db)
    // Back to schema 14's cloud_hosts, with a host in it.
    db.exec(`DROP TABLE cloud_hosts;
    CREATE TABLE cloud_hosts (
      name TEXT NOT NULL, account TEXT NOT NULL, provider TEXT NOT NULL,
      region TEXT NOT NULL, size TEXT NOT NULL, image TEXT NOT NULL,
      dns_domain TEXT, dns_name TEXT, provider_id TEXT, address TEXT, port INTEGER,
      dns_record_id TEXT, dns_owned INTEGER NOT NULL DEFAULT 0 CHECK(dns_owned IN (0,1)),
      fingerprint TEXT, pairing_hash TEXT, pairing_secret TEXT, origin TEXT,
      state TEXT NOT NULL CHECK(state IN ('creating','installing','pairing','ready','error','removing','removed')),
      error TEXT, version TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX cloud_hosts_name ON cloud_hosts(name) WHERE state<>'removed';
    ALTER TABLE cloud_hosts ADD COLUMN certificate_at INTEGER;
    ALTER TABLE cloud_hosts ADD COLUMN space_bucket TEXT;
    ALTER TABLE cloud_hosts ADD COLUMN space_region TEXT;
    ALTER TABLE cloud_hosts ADD COLUMN space_key_id TEXT;
    ALTER TABLE cloud_hosts ADD COLUMN space_secret TEXT;
    ALTER TABLE cloud_hosts ADD COLUMN space_owned INTEGER NOT NULL DEFAULT 0 CHECK(space_owned IN (0,1));
    ALTER TABLE cloud_hosts ADD COLUMN space_key_owned INTEGER NOT NULL DEFAULT 0 CHECK(space_key_owned IN (0,1));
    ALTER TABLE cloud_hosts ADD COLUMN space_pending INTEGER NOT NULL DEFAULT 0 CHECK(space_pending IN (0,1));
    INSERT INTO cloud_hosts(name,account,provider,region,size,image,fingerprint,state,version,created_at,updated_at,certificate_at,space_bucket,space_owned)
      VALUES('h','do','digitalocean','sfo3','s-1vcpu-1gb','ubuntu-24-04-x64','fp','ready','0.2.0',1,2,3,'b',1);
    UPDATE meta SET value='14' WHERE key='master_schema';`)
    assert.throws(() =>
      db.exec("UPDATE cloud_hosts SET state='updating' WHERE name='h'"),
    )
    migrateMaster(db)
    db.exec("UPDATE cloud_hosts SET state='updating' WHERE name='h'")
    assert.deepEqual(
      {
        ...(db
          .prepare(
            'SELECT name,fingerprint,state,version,created_at,certificate_at,space_bucket,space_owned FROM cloud_hosts',
          )
          .get() as object),
      },
      {
        name: 'h',
        fingerprint: 'fp',
        state: 'updating',
        version: '0.2.0',
        created_at: 1,
        certificate_at: 3,
        space_bucket: 'b',
        space_owned: 1,
      },
    )
    assert.throws(() =>
      db.exec("UPDATE cloud_hosts SET state='lost' WHERE name='h'"),
    )
    db.close()
  })

  it('M2.15 schema 31 counts the account a host was made in as keyed by an administrator, and no other', () => {
    const db = new DatabaseSync(path.join(root, 'keyed.sqlite'))
    migrateMaster(db)
    db.prepare(
      "INSERT INTO settings(area,value,updated_at,updated_by) VALUES('cloudAccounts',?,1,'paul')",
    ).run(
      JSON.stringify({
        accounts: [
          { id: 'jack', name: 'Jack', provider: 'digitalocean', key: 'k1' },
          { id: 'other', name: 'Other', provider: 'digitalocean', key: 'k2' },
          { id: 'gone', name: 'Gone', provider: 'digitalocean', key: 'k3' },
        ],
      }),
    )
    db.exec(`INSERT INTO cloud_hosts(name,account,provider,region,size,image,state,created_at,updated_at,role)
      VALUES('h','jack','digitalocean','sfo3','s','i','ready',1,2,'host'),
            ('old','gone','digitalocean','sfo3','s','i','removed',1,2,'host'),
            ('n','other','digitalocean','sfo3','s','i','ready',1,2,'worker');
    UPDATE meta SET value='30' WHERE key='master_schema';`)
    migrateMaster(db)
    const accounts = (
      JSON.parse(
        (
          db
            .prepare("SELECT value FROM settings WHERE area='cloudAccounts'")
            .get() as { value: string }
        ).value,
      ) as { accounts: Array<{ id: string; adminKeyed?: boolean }> }
    ).accounts.map((account) => [account.id, account.adminKeyed === true])
    assert.deepEqual(accounts, [
      ['jack', true],
      ['other', false],
      ['gone', false],
    ])
    db.close()
  })

  it('U13.15 schema 18 records which credential pushed each backup', () => {
    const db = new DatabaseSync(path.join(root, 'auth.sqlite'))
    migrateMaster(db)
    db.exec(`ALTER TABLE backup_runs DROP COLUMN auth;
    INSERT INTO backup_runs(started_at,finished_at,status,commit_sha) VALUES(1,2,'succeeded','c');
    UPDATE meta SET value='17' WHERE key='master_schema';`)
    migrateMaster(db)
    assert.deepEqual(
      {
        ...(db
          .prepare('SELECT commit_sha,auth FROM backup_runs')
          .get() as object),
      },
      { commit_sha: 'c', auth: null },
    )
    db.exec("UPDATE backup_runs SET auth='github'")
    db.close()
  })

  it('U5.7/U12.5 schemas 20 and 21 give reservations a block and drop upload keys', () => {
    const db = new DatabaseSync(path.join(root, 'blocks.sqlite'))
    migrateMaster(db)
    db.exec(`ALTER TABLE build_number_reservations DROP COLUMN block;
    ALTER TABLE build_reservations DROP COLUMN block;
    INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,created_at)
      VALUES(1,'p','P','https://github.com/a/p','pipeline',60,0);
    INSERT INTO build_number_reservations(project_id,key,reservation,value,created_at) VALUES(1,'app','run1','7',0);
    INSERT INTO api_keys(id,hash,name,apps,created_at,role) VALUES
      ('u','${'a'.repeat(64)}','zealot','[1]',0,'upload'),
      ('d','${'b'.repeat(64)}','ci','"all"',0,'developer');
    UPDATE meta SET value='19' WHERE key='master_schema';`)
    migrateMaster(db)
    assert.deepEqual(
      {
        ...(db
          .prepare('SELECT value,block FROM build_number_reservations')
          .get() as object),
      },
      { value: '7', block: 1 },
    )
    assert(
      db
        .prepare('PRAGMA table_info(build_reservations)')
        .all()
        .some((column) => column.name === 'block'),
    )
    assert.deepEqual(
      db
        .prepare('SELECT id FROM api_keys ORDER BY id')
        .all()
        .map((row) => row.id),
      ['d'],
    )
    // Again: nothing to add, nothing to delete.
    db.exec("UPDATE meta SET value='19' WHERE key='master_schema'")
    migrateMaster(db)
    db.close()
  })

  it('schema 27 adds the poll’s waiting columns and fills each branch’s device flag from its latest graph of build', () => {
    const db = new DatabaseSync(path.join(root, 'waiting.sqlite'))
    migrateMaster(db)
    const device = JSON.stringify({
      workflows: [{ name: 'build', triggers: [{ deviceRegistered: true }] }],
    })
    const plain = JSON.stringify({
      workflows: [{ name: 'build', triggers: [{ push: true }] }],
    })
    db.exec(`ALTER TABLE automatic_branches DROP COLUMN waiting_commit;
    ALTER TABLE automatic_branches DROP COLUMN waiting_since;
    ALTER TABLE automatic_branches DROP COLUMN device_registered;
    INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,created_at)
      VALUES(1,'p','P','https://github.com/a/p','pipeline',60,0);
    INSERT INTO automatic_branches(project_id,branch) VALUES(1,'main'),(1,'dev'),(1,'bad'),(1,'docs');
    INSERT INTO graphs(key,project_id,branch,commit_sha,workflow,graph,created) VALUES
      ('m1',1,'main','c','build','${plain}',1),
      ('m2',1,'main','c','build','${device}',5),
      ('d1',1,'dev','c','build','${device}',1),
      ('d2',1,'dev','c','build','${plain}',9),
      ('b1',1,'bad','c','build','{',3),
      ('o1',1,'docs','c','docs','${device}',4),
      ('n1',1,'gone','c','build','${device}',4);
    UPDATE meta SET value='26' WHERE key='master_schema';`)
    migrateMaster(db)
    const flags = (): unknown[][] =>
      db
        .prepare(
          'SELECT branch,device_registered,waiting_commit,waiting_since FROM automatic_branches ORDER BY branch',
        )
        .all()
        .map((row) => Object.values(row))
    const expected = [
      ['bad', null, null, null],
      ['dev', null, null, null],
      ['docs', null, null, null],
      ['main', 5, null, null],
    ]
    assert.deepEqual(flags(), expected)
    // Again: the columns are there; the flags are filled the same.
    db.exec("UPDATE meta SET value='26' WHERE key='master_schema'")
    migrateMaster(db)
    assert.deepEqual(flags(), expected)
    db.close()
  })

  it('U12.19 schema 28 lets every iOS channel take iPhone Simulator zips', () => {
    const db = new DatabaseSync(path.join(root, 'simulator.sqlite'))
    migrateMaster(db)
    db.exec(`INSERT INTO apps(id,slug,name,position,enabled) VALUES(1,'a.b','A',0,1);
    INSERT INTO channels(app_id,platform,channel_key,formats,enabled) VALUES
      (1,'ios','k1','["ipa"]',1),
      (1,'android','k2','["apk"]',1);
    UPDATE meta SET value='27' WHERE key='master_schema';`)
    migrateMaster(db)
    assert.deepEqual(
      db
        .prepare('SELECT platform,formats FROM channels ORDER BY platform')
        .all()
        .map((row) => [row.platform, row.formats]),
      [
        ['android', '["apk"]'],
        ['ios', '["ipa","zip"]'],
      ],
    )
    // The app goes to the hosts again, with its channels (schema 33 adds
    // its key change after).
    assert.deepEqual(
      db
        .prepare(
          "SELECT entity,key,operation FROM change_log WHERE entity<>'key'",
        )
        .all()
        .map((row) => [row.entity, row.key, row.operation]),
      [['app', '1', 'put']],
    )
    db.close()
  })

  it('U14.13 schema 29 gives each Apple profile its platform: macOS by distribution or bundle ID, else iOS', () => {
    const db = new DatabaseSync(path.join(root, 'profiles.sqlite'))
    migrateMaster(db)
    db.exec(`ALTER TABLE apple_profiles DROP COLUMN platform;
    INSERT INTO apple_bundle_ids(team_id,identifier,apple_id,platform,updated_at) VALUES
      ('T','a.ios','B1','IOS',0),('T','a.mac','B2','MAC_OS',0),('T','a.both','B3','UNIVERSAL',0);
    INSERT INTO apple_profiles(team_id,bundle_id,distribution,apple_id,name,uuid,content,expires_at,certificate_id,devices,capabilities,created_at) VALUES
      ('T','a.ios','adHoc','P1','n','u1','c',0,1,'','[]',0),
      ('T','a.mac','development','P2','n','u2','c',0,1,'','[]',0),
      ('T','a.both','development','P3','n','u3','c',0,1,'','[]',0),
      ('T','a.both','developerId','P4','n','u4','c',0,1,'','[]',0);
    UPDATE meta SET value='28' WHERE key='master_schema';`)
    migrateMaster(db)
    assert.deepEqual(
      db
        .prepare(
          'SELECT apple_id,platform FROM apple_profiles ORDER BY apple_id',
        )
        .all()
        .map((row) => [row.apple_id, row.platform]),
      [
        ['P1', 'ios'],
        ['P2', 'macos'],
        ['P3', 'ios'],
        ['P4', 'macos'],
      ],
    )
    db.close()
  })

  it('U12.16 schema 22 records each published or staged reservation as its default variant', () => {
    const db = new DatabaseSync(path.join(root, 'publications.sqlite'))
    migrateMaster(db)
    db.exec(`DROP TABLE build_publications;
    INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,created_at)
      VALUES(1,'p','P','https://github.com/a/p','pipeline',60,0);
    INSERT INTO jobs(id,project_id,number,workflow,branch,trigger,status,created,request)
      VALUES('job1',1,1,'build','master','request','succeeded',0,'{}');
    INSERT INTO apps(id,slug,name,position,enabled) VALUES(1,'a','A',0,1);
    INSERT INTO channels(id,app_id,platform,channel_key,formats,enabled) VALUES(1,1,'android','k','["apk"]',1);
    INSERT INTO builds(id,app_id,channel_id,platform,branch,commit_hash,version,build_number,bundle_id,format,digest,size,file_key,published_at,expires_at,state,changelog,source,custom_fields)
      VALUES(5,1,1,'android','master','c','1','7','a','apk','${'d'.repeat(64)}',1,'${'a'.repeat(32)}.apk',0,1,'ready','','pipeline','{}');
    INSERT INTO build_reservations(id,job_id,stage,attempt,project_id,app_id,platform,build_number,created_at,build_id,staged_at) VALUES
      ('published','job1','s',1,1,1,'android','7',0,5,0),
      ('staged','job1','s',1,1,1,'android','8',0,NULL,3),
      ('unused','job1','s',1,1,1,'android','9',0,NULL,NULL);
    UPDATE meta SET value='21' WHERE key='master_schema';`)
    migrateMaster(db)
    assert.deepEqual(
      db
        .prepare(
          'SELECT reservation_id,variant,digest,build_id,staged_at FROM build_publications ORDER BY reservation_id',
        )
        .all()
        .map((row) => ({ ...row })),
      [
        {
          reservation_id: 'published',
          variant: '',
          digest: 'd'.repeat(64),
          build_id: 5,
          staged_at: 0,
        },
        {
          reservation_id: 'staged',
          variant: '',
          digest: null,
          build_id: null,
          staged_at: 3,
        },
      ],
    )
    db.close()
  })

  it('schema 25 credits each API key to whoever made it: by its audit entry, else its creating account', () => {
    const db = new DatabaseSync(path.join(root, 'key-makers.sqlite'))
    migrateMaster(db)
    const hash = (n: number): string => String(n).repeat(64)
    db.exec(`ALTER TABLE api_keys DROP COLUMN created_by;
    INSERT INTO accounts(id,name,created_at) VALUES(3,'Paul Puey',0),(4,'Dana',0),(5,'Eli',0);
    INSERT INTO api_keys(id,hash,name,apps,created_at,role,creator) VALUES
      ('k1','${hash(1)}','TeamStation CI','"all"',0,'developer',3),
      ('k2','${hash(2)}','old','"all"',0,'developer',4),
      ('k3','${hash(3)}','unaudited','"all"',0,'developer',5),
      ('k4','${hash(4)}','imported','"all"',0,'developer',NULL),
      ('k5','${hash(5)}','by a key','"all"',0,'developer',NULL),
      ('k6','${hash(6)}','by the operator','"all"',0,'admin',NULL);
    INSERT INTO audit(actor,action,target,at,via) VALUES
      (3,'key.create','k1',0,'account:3'),
      (4,'key.create','k2',0,''),
      (NULL,'key.create','k5',0,'key:k1'),
      (NULL,'key.create','k6',0,'local operator'),
      (NULL,'key.create','k6',1,'key:k5'),
      (3,'key.revoke','k4',0,'account:3');
    UPDATE meta SET value='24' WHERE key='master_schema';`)
    migrateMaster(db)
    assert.deepEqual(
      Object.fromEntries(
        db
          .prepare('SELECT id,created_by FROM api_keys ORDER BY id')
          .all()
          .map((row) => [row.id, row.created_by]),
      ),
      {
        k1: 'account:3',
        k2: 'account:4',
        k3: 'account:5',
        k4: null,
        k5: 'key:k1',
        k6: 'local operator',
      },
    )
    // Again: the column is there and every key is credited already.
    db.exec("UPDATE meta SET value='24' WHERE key='master_schema'")
    migrateMaster(db)
    db.close()
  })

  it('schema 33 queues every live API key for the host, and none revoked', () => {
    const db = new DatabaseSync(path.join(root, 'key-changes.sqlite'))
    migrateMaster(db)
    const hash = (n: number): string => String(n).repeat(64)
    db.exec(`INSERT INTO api_keys(id,hash,name,apps,created_at,role,revoked) VALUES
      ('k1','${hash(1)}','live','"all"',0,'developer',0),
      ('k2','${hash(2)}','revoked','"all"',0,'developer',1),
      ('k3','${hash(3)}','also live','"all"',0,'tester',0);
    DELETE FROM change_log;
    UPDATE meta SET value='32' WHERE key='master_schema';`)
    migrateMaster(db)
    assert.deepEqual(
      db
        .prepare(
          "SELECT key,operation FROM change_log WHERE entity='key' ORDER BY key",
        )
        .all()
        .map((row) => [row.key, row.operation]),
      [
        ['*', 'delete'],
        ['k1', 'put'],
        ['k3', 'put'],
      ],
    )
    db.close()
  })

  it('U10.2 replicates each live key as its digest, role, scopes, creator and expiry, and a revocation as a delete', () => {
    const db = new DatabaseSync(path.join(root, 'key-projection.sqlite'))
    const database = new MasterDatabase(db)
    const keys = new MasterKeys(database)
    const changes = new Changes(database, (_area, value) => value)
    db.exec(
      "INSERT INTO accounts(id,name,email,role,created_at) VALUES(7,'Dev','dev@example.test','developer',0)",
    )
    const dev = {
      role: 'developer' as const,
      accountId: 7,
      label: 'account:7',
    }
    // A first change, so the next ones read as changes, not a snapshot.
    database.change('account', 7)
    const start = changes.revision()
    const made = keys.create(dev, {
      role: 'tester',
      name: 'Pull builds',
      projects: ['phones'],
      branches: ['release/*'],
      expiresAt: Date.now() + 60_000,
    })
    const projected = changes.projection('key', made.id)!
    assert.deepEqual(Object.keys(projected.row).sort(), [
      'branches',
      'creator',
      'expires_at',
      'format',
      'hash',
      'id',
      'permissions',
      'projects',
      'role',
    ])
    assert.equal(projected.row.permissions, null)
    assert.equal(projected.row.hash, keyDigest(made.token))
    assert.equal(projected.row.creator, 7)
    assert.equal(projected.row.role, 'tester')
    assert.equal(projected.row.projects, '["phones"]')
    const text = JSON.stringify(changes.snapshot())
    assert(!text.includes(made.token), 'a snapshot carries a token')
    assert(!text.includes('Pull builds'), 'a snapshot carries a key name')
    const created = changes.since(start)
    assert(created.kind === 'changes')
    assert.deepEqual(
      created.changes.map((change) => [
        change.entity,
        change.key,
        change.operation,
      ]),
      [['key', made.id, 'put']],
    )
    // A revoked key projects to nothing: the host deletes it.
    const before = changes.revision()
    keys.revoke(localOperator, made.id)
    assert.equal(changes.projection('key', made.id), undefined)
    const revoked = changes.since(before)
    assert(revoked.kind === 'changes')
    assert.deepEqual(
      revoked.changes.map((change) => [
        change.entity,
        change.key,
        change.operation,
      ]),
      [['key', made.id, 'delete']],
    )
    // Removing a person revokes their keys, each as a change.
    const second = keys.create(dev, { role: 'developer' })
    const third = keys.create(dev, { role: 'tester' })
    const removal = changes.revision()
    new People(database).remove(localOperator, 7)
    const removed = changes.since(removal)
    assert(removed.kind === 'changes')
    assert.deepEqual(
      removed.changes
        .filter((change) => change.entity === 'key')
        .map((change) => [change.key, change.operation])
        .sort(),
      [
        [second.id, 'delete'],
        [third.id, 'delete'],
      ].sort(),
    )
    assert.deepEqual(changes.entities.key!.keys(db), [])
    db.close()
  })

  it('migration 38 moves the host grace to the cluster setting and adds keys’ permission lists', () => {
    const file = path.join(root, 'migration-38.sqlite')
    const made = new MasterDatabase(new DatabaseSync(file))
    const keys = new MasterKeys(made)
    const old = keys.create(localOperator, { role: 'developer', name: 'old' })
    // Back to schema 37: no permissions column, no cluster row, the grace in host.
    made.db.exec(`
      ALTER TABLE api_keys DROP COLUMN permissions;
      INSERT INTO settings(area,value,updated_at,updated_by) VALUES('host','{"origin":"https://h.example.test","offlineGraceHours":24}',5,'account:1');
      UPDATE meta SET value='37' WHERE key='master_schema';`)
    made.db.close()
    const db = new DatabaseSync(file)
    const database = new MasterDatabase(db)
    const settings = new Settings(database)
    settings.register('host', hostArea)
    settings.register('cluster', clusterArea)
    assert.deepEqual(settings.value('cluster'), { offlineGraceHours: 24 })
    assert.deepEqual(settings.value('host'), {
      origin: 'https://h.example.test',
    })
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as Json
      ).value,
      String(MASTER_SCHEMA),
    )
    assert.equal(
      (
        db
          .prepare('SELECT permissions FROM api_keys WHERE id=?')
          .get(old.id) as Json
      ).permissions,
      null,
    )
    assert.equal(new MasterKeys(database).get(old.id)!.permissions, undefined)
    assert.deepEqual(
      (
        db
          .prepare(
            "SELECT key FROM change_log WHERE entity='setting' ORDER BY revision",
          )
          .all() as Json[]
      ).map((row) => row.key),
      ['cluster', 'host'],
    )
    // With no host row, no cluster row is written: the area's default answers.
    const bare = path.join(root, 'migration-38-bare.sqlite')
    const first = new MasterDatabase(new DatabaseSync(bare))
    first.db.exec(`
      ALTER TABLE api_keys DROP COLUMN permissions;
      UPDATE meta SET value='37' WHERE key='master_schema';`)
    first.db.close()
    const again = new MasterDatabase(new DatabaseSync(bare))
    assert.equal(
      again.db.prepare("SELECT 1 FROM settings WHERE area='cluster'").get(),
      undefined,
    )
    const defaults = new Settings(again)
    defaults.register('host', hostArea)
    defaults.register('cluster', clusterArea)
    assert.deepEqual(defaults.value('cluster'), { offlineGraceHours: 72 })
    assert.deepEqual(defaults.get(localOperator, 'cluster'), {
      offlineGraceHours: 72,
    })
    // A host row without the grace is left as it is.
    again.db.exec(`
      INSERT INTO settings(area,value,updated_at,updated_by) VALUES('host','{"origin":"https://h.example.test"}',5,'x');
      UPDATE meta SET value='37' WHERE key='master_schema';`)
    again.db.close()
    const third = new MasterDatabase(new DatabaseSync(bare))
    assert.equal(
      third.db.prepare("SELECT 1 FROM settings WHERE area='cluster'").get(),
      undefined,
    )
    // The host projection's grace for an older host: the cluster default.
    const projected = new Changes(third, (_area, value) => value).projection(
      'setting',
      'host',
    )!
    assert.deepEqual(JSON.parse(String(projected.row.value)), {
      origin: 'https://h.example.test',
      offlineGraceHours: 72,
    })
    third.db.close()
    database.db.close()
  })

  it('migration 40 adds the test-machine tables and the SSH certificates, and test_storage where 39 did not', () => {
    const file = path.join(root, 'migration-40.sqlite')
    const made = new MasterDatabase(new DatabaseSync(file))
    made.db.exec(`
      DROP TABLE test_machine_output;
      DROP TABLE test_machines;
      DROP TABLE ssh_certificates;
      DROP TABLE test_storage;
      UPDATE meta SET value='39' WHERE key='master_schema';`)
    made.db.close()
    const db = new DatabaseSync(file)
    new MasterDatabase(db)
    const tables = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'test_machine%' OR name='ssh_certificates') ORDER BY name",
        )
        .all() as Json[]
    ).map((row) => row.name)
    assert.deepEqual(tables, [
      'ssh_certificates',
      'test_machine_output',
      'test_machines',
    ])
    // A Machines-lane database at 39 had no test_storage: 40 makes it.
    assert.notEqual(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='index' AND name='test_storage_state'",
        )
        .get(),
      undefined,
    )
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as Json
      ).value,
      String(MASTER_SCHEMA),
    )
    assert(MASTER_SCHEMA >= 40)
    // Replaying it, as a database rewound to an older schema does, keeps the tables.
    db.exec("UPDATE meta SET value='39' WHERE key='master_schema'")
    new MasterDatabase(db)
    db.close()
  })

  it('migration 41 adds address_assignments with one open row per pair and one open claim per machine, and test_storage where 40 did not', () => {
    const file = path.join(root, 'migration-41.sqlite')
    const made = new MasterDatabase(new DatabaseSync(file))
    made.db.exec(`
      DROP TABLE address_assignments;
      DROP TABLE test_storage;
      UPDATE meta SET value='40' WHERE key='master_schema';`)
    made.db.close()
    const db = new DatabaseSync(file)
    new MasterDatabase(db)
    assert.deepEqual(
      (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE tbl_name='address_assignments' ORDER BY name",
          )
          .all() as Json[]
      ).map((row) => row.name),
      [
        'address_assignments',
        'address_assignments_open_machine',
        'address_assignments_open_pair',
      ],
    )
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as Json
      ).value,
      String(MASTER_SCHEMA),
    )
    assert(MASTER_SCHEMA >= 41)
    // A Pairs-lane database at 40 had no test_storage: 41 makes it.
    assert.notEqual(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='index' AND name='test_storage_state'",
        )
        .get(),
      undefined,
    )
    const insert = db.prepare(
      "INSERT INTO address_assignments(name,ip,account,machine,droplet,state,claimed_by,via,created_at) VALUES(?,?,'do-a',?,?,?,'key:k1','request',1)",
    )
    insert.run('pair-1.example.com', '203.0.113.10', 'tm-a', '1', 'assigned')
    // A second open row for the pair, or a second claim for the machine, is refused.
    assert.throws(
      () =>
        insert.run('pair-1.example.com', '203.0.113.10', null, '2', 'outside'),
      /UNIQUE/,
    )
    assert.throws(
      () =>
        insert.run(
          'pair-2.example.com',
          '203.0.113.11',
          'tm-a',
          '1',
          'pending',
        ),
      /UNIQUE/,
    )
    // Closed rows are many; an outside row has no machine.
    insert.run('pair-2.example.com', '203.0.113.11', null, '3', 'outside')
    insert.run('pair-1.example.com', '203.0.113.10', 'tm-a', '1', 'released')
    insert.run('pair-1.example.com', '203.0.113.10', 'tm-a', '1', 'released')
    assert.throws(
      () =>
        insert.run('pair-3.example.com', '203.0.113.12', 'tm-b', '4', 'held'),
      /CHECK/,
    )
    // Replaying it keeps the table and its rows.
    db.exec("UPDATE meta SET value='39' WHERE key='master_schema'")
    new MasterDatabase(db)
    assert.equal(
      (db.prepare('SELECT COUNT(*) n FROM address_assignments').get() as Json)
        .n,
      4,
    )
    db.close()
  })

  it('migration 42 adds the mesh CA and certificates, and leaves existing nodes without a mesh name', () => {
    const file = path.join(root, 'migration-42.sqlite')
    const made = new MasterDatabase(new DatabaseSync(file))
    made.db
      .prepare(
        "INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at) VALUES('mldsa65:old','','','worker','192.0.2.9',9310,'Renamed label',1)",
      )
      .run()
    // Back to schema 41: no mesh tables, no mesh columns (and none of 45's).
    made.db.exec(`
      DROP TABLE node_devices; DROP TABLE node_engines;
      DROP TABLE mesh_ca; DROP TABLE mesh_certificates;
      ALTER TABLE nodes DROP COLUMN mesh_name; ALTER TABLE nodes DROP COLUMN mesh_port;
      UPDATE meta SET value='41' WHERE key='master_schema';`)
    made.db.close()
    const db = new DatabaseSync(file)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 42)
    assert.deepEqual(
      {
        ...(db.prepare('SELECT mesh_name,mesh_port FROM nodes').get() as Json),
      },
      { mesh_name: null, mesh_port: null },
    )
    assert.equal(
      (db.prepare('SELECT count(*) AS n FROM mesh_ca').get() as Json).n,
      0,
    )
    assert.throws(
      () =>
        db
          .prepare(
            "INSERT INTO mesh_ca(id,master_name,certificate,private_key,created_at) VALUES(2,'m','c','k',1)",
          )
          .run(),
      /CHECK constraint/,
    )
    db.prepare(
      "INSERT INTO mesh_certificates(serial,node_fingerprint,mesh_name,public_key,not_before,not_after,issued_at) VALUES('5ab','mldsa65:old','old','pk',1,2,1)",
    ).run()
    // Replaying 42 keeps what is there.
    db.exec("UPDATE meta SET value='41' WHERE key='master_schema'")
    migrateMaster(db)
    assert.equal(
      (db.prepare('SELECT count(*) AS n FROM mesh_certificates').get() as Json)
        .n,
      1,
    )
    db.close()
  })

  it('migration 43 rebuilds the test machines with their rows, ids and output, and adds snapshots and restores', () => {
    const file = path.join(root, 'migration-43.sqlite')
    const made = new MasterDatabase(new DatabaseSync(file))
    // A schema-42 database: the old test_machines, with machines and output.
    made.db.exec(`
      DROP TABLE test_machine_output;
      DROP TABLE test_machines;
      DROP TABLE test_snapshots;
      DROP TABLE test_restores;`)
    made.db.close()
    assert(MASTER_SCHEMA >= 43)
    // The tables as migration 40 made them.
    const at40 = new DatabaseSync(file)
    at40.exec(`CREATE TABLE test_machines (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, creator_account INTEGER, project TEXT,
      purpose TEXT NOT NULL, labels TEXT NOT NULL, request TEXT NOT NULL,
      os TEXT NOT NULL, version TEXT NOT NULL, arch TEXT NOT NULL,
      provider TEXT NOT NULL, account TEXT, region TEXT NOT NULL, size TEXT NOT NULL,
      cores INTEGER NOT NULL, memory_gb REAL NOT NULL, disk_gb REAL NOT NULL,
      price_hourly REAL NOT NULL, capabilities TEXT NOT NULL,
      reach TEXT NOT NULL CHECK(reach IN ('inbound','outbound')),
      provider_id TEXT, address TEXT, port INTEGER, host_key TEXT NOT NULL,
      machine_key TEXT NOT NULL, reach_token_hash TEXT,
      state TEXT NOT NULL CHECK(state IN ('creating','initializing','ready','init-failed','destroying','destroyed')),
      reason TEXT, init_script TEXT, init_sha256 TEXT, init_exit INTEGER,
      created_at INTEGER NOT NULL, ready_at INTEGER, expires_at INTEGER NOT NULL,
      destroyed_at INTEGER
    ) STRICT;
    CREATE INDEX test_machines_state ON test_machines(state);
    CREATE INDEX test_machines_owner ON test_machines(owner);
    CREATE TABLE test_machine_output (
      machine TEXT NOT NULL REFERENCES test_machines(id), seq INTEGER NOT NULL,
      at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(machine, seq)
    ) STRICT;
    INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,reason,created_at,expires_at)
      VALUES('tm-aaaaaaaaaa','key:k1','p','[]','{}','ubuntu','24.04','x64','fixture','r','s',1,1,1,0,'{}','inbound','h','k','init-failed','exit 3',1,2),
            ('tm-bbbbbbbbbb','key:k2','p','[]','{}','ubuntu','24.04','x64','fixture','r','s',1,1,1,0,'{}','inbound','h','k','destroyed',NULL,3,4);
    INSERT INTO test_machine_output(machine,seq,at,data) VALUES('tm-aaaaaaaaaa',1,5,'one'),('tm-aaaaaaaaaa',2,6,'two');
    UPDATE meta SET value='42' WHERE key='master_schema';`)
    const before = {
      machines: at40.prepare('SELECT * FROM test_machines ORDER BY id').all(),
      output: at40
        .prepare('SELECT * FROM test_machine_output ORDER BY machine, seq')
        .all(),
    }
    at40.close()
    const db = new DatabaseSync(file)
    new MasterDatabase(db)
    assert.deepEqual(
      db
        .prepare('SELECT * FROM test_machines ORDER BY id')
        .all()
        .map((row) => {
          // Columns later migrations add: no snapshot, no pool, the first attempt, no holder.
          const { from_snapshot, pool, attempt, holder, ...rest } = row as Json
          assert.equal(from_snapshot, null)
          assert.equal(pool, null)
          assert.equal(attempt, 1)
          assert.equal(holder, null)
          return rest
        }),
      before.machines.map((row) => ({ ...row })),
    )
    assert.deepEqual(
      db
        .prepare('SELECT * FROM test_machine_output ORDER BY machine, seq')
        .all()
        .map((row) => ({ ...row })),
      before.output.map((row) => ({ ...row })),
    )
    // The output still references the machines, with foreign keys on.
    assert.throws(() =>
      db
        .prepare(
          "INSERT INTO test_machine_output(machine,seq,at,data) VALUES('tm-nonenonene',1,1,'x')",
        )
        .run(),
    )
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    db.prepare(
      "UPDATE test_machines SET state='snapshotting', from_snapshot='ts-aaaaaaaaaa' WHERE id='tm-aaaaaaaaaa'",
    ).run()
    db.prepare(
      "UPDATE test_machines SET state='restoring' WHERE id='tm-aaaaaaaaaa'",
    ).run()
    assert.throws(() =>
      db.prepare("UPDATE test_machines SET state='paused'").run(),
    )
    const names = (type: string): string[] =>
      (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type=? AND (tbl_name LIKE 'test_%') ORDER BY name",
          )
          .all(type) as Json[]
      ).map((row) => row.name)
    // 48's copies table stays: only 43's tables were dropped.
    assert.deepEqual(names('table'), [
      'test_machine_output',
      'test_machines',
      'test_restores',
      'test_snapshot_transfers',
      'test_snapshots',
      'test_storage',
    ])
    assert.deepEqual(
      names('index').filter((name) => !name.startsWith('sqlite_autoindex')),
      [
        'test_machines_holder',
        'test_machines_owner',
        'test_machines_pool',
        'test_machines_state',
        'test_restores_machine',
        'test_snapshot_transfers_snapshot',
        'test_snapshots_live_name',
        'test_snapshots_machine',
        'test_snapshots_state',
        'test_storage_state',
      ],
    )
    const columns = (table: string): string[] =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as Json[]).map(
        (column) => column.name,
      )
    assert(columns('test_snapshots').includes('action_id'))
    assert(columns('test_snapshots').includes('ttl_hours'))
    assert(columns('test_restores').includes('action_id'))
    // Live names are unique; failed, deleting and deleted rows hold none.
    const insert = db.prepare(
      `INSERT INTO test_snapshots(id,name,machine,creator,provider,provider_name,os,version,arch,size,region,mode,state,created_at,expires_at)
       VALUES(?,'same','tm-aaaaaaaaaa','key:k1','digitalocean','p','ubuntu','24.04','x64','s','r','live',?,1,2)`,
    )
    insert.run('ts-aaaaaaaaaa', 'available')
    assert.throws(() => insert.run('ts-bbbbbbbbbb', 'creating'))
    for (const [id, state] of [
      ['ts-cccccccccc', 'failed'],
      ['ts-dddddddddd', 'deleting'],
      ['ts-eeeeeeeeee', 'deleted'],
    ] as const)
      insert.run(id, state)
    // Replaying 40 rebuilds nothing and keeps every row.
    db.exec("UPDATE meta SET value='42' WHERE key='master_schema'")
    new MasterDatabase(db)
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS n FROM test_snapshots').get() as Json).n,
      4,
    )
    assert.equal(
      (
        db
          .prepare(
            "SELECT from_snapshot FROM test_machines WHERE id='tm-aaaaaaaaaa'",
          )
          .get() as Json
      ).from_snapshot,
      'ts-aaaaaaaaaa',
    )
    db.close()
  })

  it('brings a Snapshots-lane database at 39, a Mesh-lane one at 38 and a Cloud-lane one at 39 (2.0’s numbers before 1.2.2’s 36) up to the current schema with every table, keeping their rows', () => {
    const tableNames = (db: DatabaseSync): string[] =>
      (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('test_storage','test_machines','test_machine_output','ssh_certificates','address_assignments','mesh_ca','mesh_certificates','test_snapshots','test_restores','device_farm_sessions') ORDER BY name",
          )
          .all() as Json[]
      ).map((row) => row.name as string)
    const every = [
      'address_assignments',
      'device_farm_sessions',
      'mesh_ca',
      'mesh_certificates',
      'ssh_certificates',
      'test_machine_output',
      'test_machines',
      'test_restores',
      'test_snapshots',
      'test_storage',
    ]
    const schemaOf = (db: DatabaseSync): string =>
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as Json
      ).value as string
    const meshColumns = (db: DatabaseSync): string[] =>
      (db.prepare('PRAGMA table_info(nodes)').all() as Json[])
        .map((column) => column.name as string)
        .filter((name) => name.startsWith('mesh_'))
        .sort()

    // A Snapshots-lane build's 39: test machines with from_snapshot,
    // snapshots and restores; no test storage, address pairs or mesh.
    const snapshotsFile = path.join(root, 'lane-snapshots-39.sqlite')
    const snapshotsMade = new MasterDatabase(new DatabaseSync(snapshotsFile))
    snapshotsMade.db.exec(`
      DROP TABLE test_storage; DROP TABLE address_assignments;
      DROP TABLE mesh_ca; DROP TABLE mesh_certificates;
      DROP TABLE device_farm_sessions;
      ALTER TABLE nodes DROP COLUMN mesh_name; ALTER TABLE nodes DROP COLUMN mesh_port;
      INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,created_at,expires_at,from_snapshot)
        VALUES('tm-ssssssssss','key:k1','p','[]','{}','ubuntu','24.04','x64','fixture','r','s',1,1,1,0,'{}','inbound','h','k','ready',1,2,'ts-ssssssssss');
      INSERT INTO test_snapshots(id,name,machine,creator,creator_account,provider,account,provider_id,provider_name,action_id,os,version,arch,size,region,regions,size_gb,min_disk_gb,mode,prior_state,state,ttl_hours,created_at,completed_at,expires_at)
        VALUES('ts-ssssssssss','lane-one','tm-ssssssssss','key:k1',NULL,'digitalocean','do-test','1234','mason-tm-m0-ts-ssssssssss','2701','ubuntu','24.04','x64','s-1vcpu-1gb','nyc3','["nyc3"]',2.5,25,'stop','ready','available',48,1,2,3);
      UPDATE meta SET value='39' WHERE key='master_schema';`)
    snapshotsMade.db.close()
    const snapshots = new DatabaseSync(snapshotsFile)
    new MasterDatabase(snapshots)
    assert.equal(schemaOf(snapshots), String(MASTER_SCHEMA))
    assert.deepEqual(tableNames(snapshots), every)
    assert.deepEqual(meshColumns(snapshots), ['mesh_name', 'mesh_port'])
    assert.equal(
      (
        snapshots
          .prepare(
            "SELECT from_snapshot FROM test_machines WHERE id='tm-ssssssssss'",
          )
          .get() as Json
      ).from_snapshot,
      'ts-ssssssssss',
    )
    assert.equal(
      (
        snapshots
          .prepare("SELECT state FROM test_snapshots WHERE id='ts-ssssssssss'")
          .get() as Json
      ).state,
      'available',
    )
    snapshots.close()

    // A Mesh-lane build's 38: the mesh tables and columns, and none of
    // Storage's, Machines', Pairs' or Snapshots' tables.
    const meshFile = path.join(root, 'lane-mesh-38.sqlite')
    const meshMade = new MasterDatabase(new DatabaseSync(meshFile))
    meshMade.db.exec(`
      DROP TABLE test_restores; DROP TABLE test_snapshots;
      DROP TABLE test_machine_output; DROP TABLE test_machines;
      DROP TABLE ssh_certificates; DROP TABLE address_assignments;
      DROP TABLE test_storage; DROP TABLE device_farm_sessions;
      INSERT INTO mesh_ca(id,master_name,certificate,private_key,created_at) VALUES(1,'m','c','k',1);
      UPDATE meta SET value='38' WHERE key='master_schema';`)
    meshMade.db.close()
    const mesh = new DatabaseSync(meshFile)
    new MasterDatabase(mesh)
    assert.equal(schemaOf(mesh), String(MASTER_SCHEMA))
    assert.deepEqual(tableNames(mesh), every)
    assert.deepEqual(meshColumns(mesh), ['mesh_name', 'mesh_port'])
    assert.equal(
      (mesh.prepare('SELECT master_name FROM mesh_ca').get() as Json)
        .master_name,
      'm',
    )
    // 40 made test_machines in its old shape; 43 rebuilt it.
    assert(
      (mesh.prepare('PRAGMA table_info(test_machines)').all() as Json[]).some(
        (column) => column.name === 'from_snapshot',
      ),
    )
    mesh.close()

    // A Cloud-lane build's 39: the mesh and Device Farm's sessions, and
    // none of Storage's, Machines', Pairs' or Snapshots' tables.
    const cloudFile = path.join(root, 'lane-cloud-39.sqlite')
    const cloudMade = new MasterDatabase(new DatabaseSync(cloudFile))
    cloudMade.db.exec(`
      DROP TABLE test_restores; DROP TABLE test_snapshots;
      DROP TABLE test_machine_output; DROP TABLE test_machines;
      DROP TABLE ssh_certificates; DROP TABLE address_assignments;
      DROP TABLE test_storage;
      INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,price_per_minute) VALUES('arn:lane','df','df-1','Google Pixel 8','ANDROID',1,0.17);
      UPDATE meta SET value='39' WHERE key='master_schema';`)
    cloudMade.db.close()
    const cloud = new DatabaseSync(cloudFile)
    new MasterDatabase(cloud)
    assert.equal(schemaOf(cloud), String(MASTER_SCHEMA))
    assert.deepEqual(tableNames(cloud), every)
    assert.deepEqual(meshColumns(cloud), ['mesh_name', 'mesh_port'])
    assert.equal(
      (cloud.prepare('SELECT ref FROM device_farm_sessions').get() as Json).ref,
      'arn:lane',
    )
    cloud.close()
  })
  it('migration 44 adds device_farm_sessions, and replaying it keeps the rows', () => {
    const file = path.join(root, 'migration-44.sqlite')
    const made = new MasterDatabase(new DatabaseSync(file))
    // Back to schema 43: no Device Farm ledger.
    made.db.exec(`
      DROP TABLE device_farm_sessions;
      UPDATE meta SET value='43' WHERE key='master_schema';`)
    made.db.close()
    const db = new DatabaseSync(file)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 44)
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as Json
      ).value,
      String(MASTER_SCHEMA),
    )
    assert.deepEqual(
      db
        .prepare('PRAGMA table_info(device_farm_sessions)')
        .all()
        .map((column) => column.name),
      [
        'ref',
        'account',
        'device',
        'model',
        'platform',
        'holder',
        'started_at',
        'released_at',
        'metered_minutes',
        'total_minutes',
        'estimated',
        'price_per_minute',
        'session_minutes',
      ],
    )
    db.prepare(
      "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,price_per_minute) VALUES('arn:s','df','df-1','Pixel','ANDROID',1,0.17)",
    ).run()
    // STRICT: a price that is not a number is refused.
    assert.throws(
      () =>
        db
          .prepare(
            "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,price_per_minute) VALUES('arn:t','df','df-2','Pixel','ANDROID',1,'x')",
          )
          .run(),
      /cannot store TEXT value in REAL column/,
    )
    db.exec("UPDATE meta SET value='43' WHERE key='master_schema'")
    migrateMaster(db)
    assert.equal(
      (
        db
          .prepare('SELECT count(*) AS n FROM device_farm_sessions')
          .get() as Json
      ).n,
      1,
    )
    db.close()
  })

  it('migration 45 adds node_devices and node_engines on a P5 database with nodes and mesh rows, and runs again as a no-op', () => {
    const file = path.join(root, 'migration-45.sqlite')
    const made = new MasterDatabase(new DatabaseSync(file))
    made.db.exec(`
      INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,mesh_name,mesh_port)
        VALUES('mldsa65:w','','','worker','192.0.2.9',9310,'w',1,'w',9330);
      INSERT INTO mesh_certificates(serial,node_fingerprint,mesh_name,public_key,not_before,not_after,issued_at)
        VALUES('5ab','mldsa65:w','w','pk',1,2,1);
      DROP TABLE node_devices; DROP TABLE node_engines;
      UPDATE meta SET value='44' WHERE key='master_schema';`)
    made.db.close()
    const db = new DatabaseSync(file)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 45)
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as {
          value: string
        }
      ).value,
      String(MASTER_SCHEMA),
    )
    db.prepare(
      "INSERT INTO node_devices(node,device,created_at,updated_at) VALUES('mldsa65:w','mock-1',1,1)",
    ).run()
    db.prepare(
      "INSERT INTO node_engines(node,settings,updated_at) VALUES('mldsa65:w','{}',1)",
    ).run()
    // No reference to nodes: a row under a fingerprint nodes has not.
    db.prepare(
      "INSERT INTO node_devices(node,device,created_at,updated_at) VALUES('mldsa65:master','mac',1,1)",
    ).run()
    assert.deepEqual(
      {
        ...(db
          .prepare(
            "SELECT name,description,capabilities,shaping,lease_max_seconds,unshare_after_lease FROM node_devices WHERE device='mock-1'",
          )
          .get() as Json),
      },
      {
        name: null,
        description: '',
        capabilities: null,
        shaping: null,
        lease_max_seconds: null,
        unshare_after_lease: 0,
      },
    )
    // The P5 rows are untouched, and a second run keeps what is there.
    db.exec("UPDATE meta SET value='44' WHERE key='master_schema'")
    migrateMaster(db)
    assert.equal(
      (db.prepare('SELECT count(*) AS n FROM node_devices').get() as Json).n,
      2,
    )
    assert.equal(
      (db.prepare('SELECT count(*) AS n FROM node_engines').get() as Json).n,
      1,
    )
    assert.equal(
      (db.prepare('SELECT count(*) AS n FROM mesh_certificates').get() as Json)
        .n,
      1,
    )
    db.close()
  })

  it('U5.3 migration 46 adds device_farm_sessions.session_minutes to a schema 45 database, keeps its rows, and runs again as a no-op', () => {
    const file = path.join(root, 'migration-46.sqlite')
    const made = new MasterDatabase(new DatabaseSync(file))
    // Back to schema 45: the table as 44 made it, with a row.
    made.db.exec(`
      DROP TABLE device_farm_sessions;
      CREATE TABLE device_farm_sessions (
        ref TEXT PRIMARY KEY, account TEXT NOT NULL, device TEXT NOT NULL,
        model TEXT NOT NULL, platform TEXT NOT NULL, holder TEXT,
        started_at INTEGER NOT NULL, released_at INTEGER,
        metered_minutes REAL, total_minutes REAL,
        estimated INTEGER NOT NULL DEFAULT 0, price_per_minute REAL NOT NULL
      ) STRICT;
      INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,price_per_minute)
        VALUES('arn:old','df','df-1','Pixel','ANDROID',1,0.17);
      UPDATE meta SET value='45' WHERE key='master_schema';`)
    // A backup taken at 45: the snapshot a backup seals is a VACUUM INTO
    // copy, and a restore puts it back as master.sqlite.
    const snapshot = path.join(root, 'migration-46-backup.sqlite')
    made.db.prepare('VACUUM INTO ?').run(snapshot)
    made.db.close()
    const db = new DatabaseSync(file)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 46)
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as Json
      ).value,
      String(MASTER_SCHEMA),
    )
    assert.deepEqual(
      {
        ...(db
          .prepare(
            "SELECT ref,price_per_minute,session_minutes FROM device_farm_sessions WHERE ref='arn:old'",
          )
          .get() as Json),
      },
      { ref: 'arn:old', price_per_minute: 0.17, session_minutes: null },
    )
    db.prepare(
      "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,price_per_minute,session_minutes) VALUES('arn:new','df','df-2','Pixel','ANDROID',2,0.17,60)",
    ).run()
    // STRICT: a length that is not a number is refused.
    assert.throws(
      () =>
        db
          .prepare(
            "INSERT INTO device_farm_sessions(ref,account,device,model,platform,started_at,price_per_minute,session_minutes) VALUES('arn:bad','df','df-3','Pixel','ANDROID',3,0.17,'x')",
          )
          .run(),
      /cannot store TEXT value in REAL column/,
    )
    // Replayed (a database rewound to 45): the column and rows stay.
    db.exec("UPDATE meta SET value='45' WHERE key='master_schema'")
    migrateMaster(db)
    assert.deepEqual(
      (
        db
          .prepare(
            'SELECT ref,session_minutes FROM device_farm_sessions ORDER BY ref',
          )
          .all() as Json[]
      ).map((entry) => [entry.ref, entry.session_minutes]),
      [
        ['arn:new', 60],
        ['arn:old', null],
      ],
    )
    db.close()
    // The restored backup migrates when the master opens it.
    const restored = new MasterDatabase(new DatabaseSync(snapshot))
    assert.deepEqual(
      {
        ...(restored.db
          .prepare(
            "SELECT m.value AS schema,d.ref,d.session_minutes FROM meta m, device_farm_sessions d WHERE m.key='master_schema'",
          )
          .get() as Json),
      },
      { schema: String(MASTER_SCHEMA), ref: 'arn:old', session_minutes: null },
    )
    restored.db.close()
  })

  it('U9.4 migration 50 adds test_storage.labels to a schema 49 database, its Spaces answering [], and runs again as a no-op', () => {
    const file = path.join(root, 'migration-50.sqlite')
    const made = new MasterDatabase(new DatabaseSync(file))
    // Back to schema 49, with a Space.
    made.db.exec(`
      ALTER TABLE test_storage DROP COLUMN labels;
      INSERT INTO test_storage(name,account,region,endpoint,owner,owner_label,state,created_at,expires_at) VALUES('kept-space','do','sfo3','https://sfo3.digitaloceanspaces.com','account:1','Mona','ready',1,2);
      UPDATE meta SET value='49' WHERE key='master_schema';`)
    made.db.close()
    const db = new DatabaseSync(file)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 50)
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as Json
      ).value,
      String(MASTER_SCHEMA),
    )
    const labels = (): unknown =>
      (
        db
          .prepare("SELECT labels FROM test_storage WHERE name='kept-space'")
          .get() as Json
      ).labels
    assert.equal(labels(), '[]')
    db.prepare(
      "UPDATE test_storage SET labels='[\"ci\"]' WHERE name='kept-space'",
    ).run()
    // Replayed (a database rewound to 49): the column and its value stay.
    db.exec("UPDATE meta SET value='49' WHERE key='master_schema'")
    migrateMaster(db)
    assert.equal(labels(), '["ci"]')
    db.close()
  })

  it('U6.7 migration 49 adds test_storage.cors to a schema 48 database, keeps its Spaces, and runs again as a no-op', () => {
    const file = path.join(root, 'migration-49.sqlite')
    const made = new MasterDatabase(new DatabaseSync(file))
    // Back to schema 48, with a Space.
    made.db.exec(`
      ALTER TABLE test_storage DROP COLUMN cors;
      INSERT INTO test_storage(name,account,region,endpoint,owner,owner_label,state,created_at,expires_at) VALUES('kept-space','do','sfo3','https://sfo3.digitaloceanspaces.com','account:1','Mona','ready',1,2);
      UPDATE meta SET value='48' WHERE key='master_schema';`)
    made.db.close()
    const db = new DatabaseSync(file)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 49)
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as Json
      ).value,
      String(MASTER_SCHEMA),
    )
    assert(
      (db.prepare('PRAGMA table_info(test_storage)').all() as Json[]).some(
        (column) => column.name === 'cors',
      ),
    )
    // The existing Space answers no cors; a stored one round-trips.
    assert.equal(
      (
        db
          .prepare("SELECT cors FROM test_storage WHERE name='kept-space'")
          .get() as Json
      ).cors,
      null,
    )
    db.prepare(
      'UPDATE test_storage SET cors=\'{"origins":["*"]}\' WHERE name=\'kept-space\'',
    ).run()
    // Replayed (a database rewound to 48): the column and its value stay.
    db.exec("UPDATE meta SET value='48' WHERE key='master_schema'")
    migrateMaster(db)
    assert.equal(
      (
        db
          .prepare("SELECT cors FROM test_storage WHERE name='kept-space'")
          .get() as Json
      ).cors,
      '{"origins":["*"]}',
    )
    db.close()
  })

  it('U3 migration 61 adds test_machines.pool to a schema 60 database, keeps its machines, drops testMachines.accounts, and runs again as a no-op', () => {
    const file = path.join(root, 'migration-61.sqlite')
    const made = new MasterDatabase(new DatabaseSync(file))
    made.db.exec(`
      DROP INDEX test_machines_pool;
      ALTER TABLE test_machines DROP COLUMN pool;
      INSERT INTO test_machines(id,owner,purpose,labels,request,os,version,arch,provider,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,state,created_at,expires_at)
        VALUES('tm-aaaaaaaaaa','key:k1','p','[]','{}','ubuntu','24.04','x64','fixture','r','s',1,1,1,0,'{}','inbound','k','k','ready',1,2),
              ('tm-bbbbbbbbbb','key:k2','p','[]','{}','ubuntu','24.04','x64','fixture','r','s',1,1,1,0,'{}','inbound','k','k','destroyed',1,2);
      INSERT INTO settings(area,value,updated_at,updated_by)
        VALUES('testMachines','{"accounts":["do"],"regions":["nyc3"],"maxTtlMinutes":600}',1,'paul');
      UPDATE meta SET value='60' WHERE key='master_schema';`)
    made.db.close()
    const db = new DatabaseSync(file)
    const upgraded = (): unknown[] => [
      db.prepare("SELECT value FROM meta WHERE key='master_schema'").get()!
        .value,
      JSON.parse(
        String(
          db
            .prepare("SELECT value FROM settings WHERE area='testMachines'")
            .get()!.value,
        ),
      ),
      db
        .prepare('SELECT id,owner,state,pool FROM test_machines ORDER BY id')
        .all()
        .map((row) => Object.values(row)),
    ]
    migrateMaster(db)
    const after = [
      String(MASTER_SCHEMA),
      { regions: ['nyc3'], maxTtlMinutes: 600 },
      [
        ['tm-aaaaaaaaaa', 'key:k1', 'ready', null],
        ['tm-bbbbbbbbbb', 'key:k2', 'destroyed', null],
      ],
    ]
    assert.deepEqual(upgraded(), after)
    db.exec("UPDATE meta SET value='60' WHERE key='master_schema'")
    migrateMaster(db)
    assert.deepEqual(upgraded(), after)
    // The count reads the live machines' index, not the table.
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT pool,COUNT(*) AS n FROM test_machines WHERE state<>'destroyed' AND pool IS NOT NULL GROUP BY pool",
      )
      .all()
      .map((row) => String(row.detail))
    assert(
      plan.every((step) => /test_machines_pool/.test(step)),
      plan.join('; '),
    )
    db.close()
  })

  it('migration 60 adds backup_parts to a schema 59 database, and replaying it keeps its rows', () => {
    const file = path.join(root, 'migration-60.sqlite')
    const made = new MasterDatabase(new DatabaseSync(file))
    made.db.exec(`
      DROP TABLE backup_parts;
      INSERT INTO backup_runs(started_at,status) VALUES(1,'succeeded');
      UPDATE meta SET value='59' WHERE key='master_schema';`)
    made.db.close()
    const db = new DatabaseSync(file)
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 60)
    const schema = (): unknown =>
      db.prepare("SELECT value FROM meta WHERE key='master_schema'").get()!
        .value
    assert.equal(schema(), String(MASTER_SCHEMA))
    const count = (table: string): unknown =>
      db.prepare(`SELECT COUNT(*) n FROM ${table}`).get()!.n
    // Empty, so the first backup after the upgrade seals every part.
    assert.equal(count('backup_parts'), 0)
    assert.equal(count('backup_runs'), 1)
    const insert = db.prepare(
      "INSERT INTO backup_parts(path,digest,blob,sha256) VALUES('schema.enc','d','b','s')",
    )
    insert.run()
    assert.throws(() => insert.run(), /UNIQUE/)
    db.exec("UPDATE meta SET value='59' WHERE key='master_schema'")
    migrateMaster(db)
    assert.equal(schema(), String(MASTER_SCHEMA))
    assert.equal(count('backup_parts'), 1)
    db.close()
  })

  // Schema 61 is 2.17.0's: both upgrades run on it, in order.
  for (const from of [61, 62])
    it(`U13 migration 63 adds the push tables to a schema ${from} database, and replaying it keeps their rows`, () => {
      const file = path.join(root, `migration-63-${from}.sqlite`)
      const made = new MasterDatabase(new DatabaseSync(file))
      made.db.exec(`
      DROP TABLE push_subscriptions;
      DROP TABLE push_deliveries;
      INSERT INTO accounts(id,name,created_at) VALUES(7,'Ann',1);
      UPDATE meta SET value='${from}' WHERE key='master_schema';`)
      if (from === 61)
        made.db.exec('ALTER TABLE test_machines DROP COLUMN attempt')
      made.db.close()
      const db = new DatabaseSync(file)
      db.exec('PRAGMA foreign_keys=ON')
      migrateMaster(db)
      assert(MASTER_SCHEMA >= 63)
      db.prepare('SELECT attempt FROM test_machines').all()
      const schema = (): unknown =>
        db.prepare("SELECT value FROM meta WHERE key='master_schema'").get()!
          .value
      assert.equal(schema(), String(MASTER_SCHEMA))
      db.exec(`
      INSERT INTO push_subscriptions VALUES('s1',7,'h','https://p.example/1','k','a',1,1);
      INSERT INTO push_deliveries(subscription,notice,occasion,state,expires_at,created_at)
        VALUES('s1','cloudBudget','2026-12:80','sent',9,1);`)
      // One row per occasion, and only the states the sender knows.
      for (const [occasion, state] of [
        ['2026-12:80', 'due'],
        ['2026-12:95', 'lost'],
      ])
        assert.throws(
          () =>
            db
              .prepare(
                "INSERT INTO push_deliveries(subscription,notice,occasion,state,expires_at,created_at) VALUES('s1','cloudBudget',?,?,9,1)",
              )
              .run(occasion!, state!),
          /constraint failed/,
        )
      db.exec(`UPDATE meta SET value='${from}' WHERE key='master_schema'`)
      migrateMaster(db)
      assert.equal(schema(), String(MASTER_SCHEMA))
      const count = (table: string): unknown =>
        db.prepare(`SELECT COUNT(*) n FROM ${table}`).get()!.n
      assert.equal(count('push_subscriptions'), 1)
      // An account's row takes its browsers; what they were sent stays.
      db.exec('DELETE FROM accounts WHERE id=7')
      assert.equal(count('push_subscriptions'), 0)
      assert.equal(count('push_deliveries'), 1)
      db.close()
    })

  it('migration 65 adds what each pool machine was made with to a schema 64 database, empty for those it has, and runs again as a no-op', () => {
    const file = path.join(root, 'migration-65.sqlite')
    const made = new MasterDatabase(new DatabaseSync(file))
    made.db.exec(`
      ALTER TABLE cloud_machines DROP COLUMN made_with;
      INSERT INTO cloud_machines(pool,state,size,created_at) VALUES('linux','ready','s-1vcpu-1gb',0);
      UPDATE meta SET value='64' WHERE key='master_schema';`)
    made.db.close()
    const db = new DatabaseSync(file)
    db.exec('PRAGMA foreign_keys=ON')
    for (const text of [null, '{"slots":1}']) {
      migrateMaster(db)
      assert(MASTER_SCHEMA >= 65)
      assert.equal(
        (db.prepare('SELECT made_with FROM cloud_machines').get() as Json)
          .made_with,
        text,
      )
      db.exec(`UPDATE cloud_machines SET made_with='{"slots":1}';
        UPDATE meta SET value='64' WHERE key='master_schema'`)
    }
    db.close()
  })

  it('U5.8 migration 48 adds test_snapshot_transfers to a schema 47 database, keeps its snapshots, and runs again as a no-op', () => {
    const file = path.join(root, 'migration-48.sqlite')
    const made = new MasterDatabase(new DatabaseSync(file))
    // Back to schema 47, with a snapshot.
    made.db.exec(`
      DROP TABLE test_snapshot_transfers;
      INSERT INTO test_snapshots(id,name,machine,creator,provider,provider_name,os,version,arch,size,region,regions,mode,state,created_at,expires_at)
        VALUES('ts-aaaaaaaaaa','kept','tm-aaaaaaaaaa','key:k1','digitalocean','p','ubuntu','24.04','x64','s','nyc3','["nyc3"]','live','available',1,2);
      UPDATE meta SET value='47' WHERE key='master_schema';`)
    made.db.close()
    const db = new DatabaseSync(file)
    db.exec('PRAGMA foreign_keys=ON')
    migrateMaster(db)
    assert(MASTER_SCHEMA >= 48)
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as Json
      ).value,
      String(MASTER_SCHEMA),
    )
    assert.deepEqual(
      (
        db.prepare('PRAGMA table_info(test_snapshot_transfers)').all() as Json[]
      ).map((column) => column.name),
      [
        'id',
        'snapshot',
        'region',
        'actor',
        'action_id',
        'state',
        'reason',
        'started_at',
        'ended_at',
      ],
    )
    assert(
      (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='test_snapshot_transfers'",
          )
          .all() as Json[]
      ).some((index) => index.name === 'test_snapshot_transfers_snapshot'),
    )
    const insert = db.prepare(
      "INSERT INTO test_snapshot_transfers(snapshot,region,actor,state,started_at) VALUES(?,'sfo3','key:k1',?,3)",
    )
    insert.run('ts-aaaaaaaaaa', 'running')
    // Only the three states, and only a snapshot that exists.
    assert.throws(() => insert.run('ts-aaaaaaaaaa', 'copying'), /CHECK/)
    assert.throws(() => insert.run('ts-nonenonene', 'done'), /FOREIGN KEY/)
    // Replayed (a database rewound to 47): the table and its row stay.
    db.exec("UPDATE meta SET value='47' WHERE key='master_schema'")
    migrateMaster(db)
    assert.deepEqual(
      (
        db
          .prepare('SELECT snapshot,region,state FROM test_snapshot_transfers')
          .all() as Json[]
      ).map((entry) => ({ ...entry })),
      [{ snapshot: 'ts-aaaaaaaaaa', region: 'sfo3', state: 'running' }],
    )
    assert.equal(
      (db.prepare('SELECT name FROM test_snapshots').get() as Json).name,
      'kept',
    )
    db.close()
  })

  it('finds a key by its token: v1 by id, builder by digest, anything else nowhere', () => {
    const v1 = `mason_v1_${'a'.repeat(32)}.${'B'.repeat(43)}`
    assert.deepEqual(tokenLookup(v1), {
      by: 'id',
      id: 'a'.repeat(32),
      digest: keyDigest(v1),
    })
    const builder = 'c'.repeat(64)
    assert.deepEqual(tokenLookup(builder), {
      by: 'hash',
      digest: keyDigest(builder),
    })
    for (const token of [undefined, 42, '', 'mason_v1_short', 'C'.repeat(64)])
      assert.equal(tokenLookup(token), undefined)
    // A missing or malformed stored digest never matches, and still compares.
    assert.equal(digestMatches(keyDigest(v1), keyDigest(v1)), true)
    assert.equal(digestMatches(keyDigest(v1), keyDigest(builder)), false)
    assert.equal(digestMatches(keyDigest(v1), undefined), false)
    assert.equal(digestMatches(keyDigest(v1), 'not hex'), false)
  })

  it('U7.2 schema 24 labels every node, permanent cloud worker and pool setup, as each ran setup before', () => {
    const db = new DatabaseSync(path.join(root, 'setup-label.sqlite'))
    migrateMaster(db)
    db.exec(`INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,last_seen,labels) VALUES
      ('a','','','worker','h',1,'a',0,0,'[]'),
      ('b','','','worker','h',2,'b',0,0,'["signing"]'),
      ('c','','','worker','h',3,'c',0,0,'["setup","x"]');
    INSERT INTO cloud_hosts(name,account,provider,region,size,image,state,created_at,updated_at,role,labels) VALUES
      ('w','do','digitalocean','sfo3','s','i','ready',0,0,'worker','["gpu"]'),
      ('h','do','digitalocean','sfo3','s','i','ready',0,0,'host','[]');
    INSERT INTO settings(area,value,updated_at,updated_by) VALUES('cloud','{"pools":[{"name":"p","labels":[]},{"name":"q"}]}',0,'test');
    UPDATE meta SET value='23' WHERE key='master_schema';`)
    migrateMaster(db)
    assert.deepEqual(
      db
        .prepare('SELECT fingerprint,labels FROM nodes ORDER BY fingerprint')
        .all()
        .map((row) => [row.fingerprint, JSON.parse(String(row.labels))]),
      [
        ['a', ['setup']],
        ['b', ['signing', 'setup']],
        ['c', ['setup', 'x']],
      ],
    )
    assert.deepEqual(
      db
        .prepare('SELECT name,labels FROM cloud_hosts ORDER BY name')
        .all()
        .map((row) => [row.name, JSON.parse(String(row.labels))]),
      [
        ['h', []],
        ['w', ['gpu', 'setup']],
      ],
    )
    const cloud = JSON.parse(
      String(
        (
          db.prepare("SELECT value FROM settings WHERE area='cloud'").get() as {
            value: string
          }
        ).value,
      ),
    ) as { pools: Array<{ labels: string[] }> }
    assert.deepEqual(
      cloud.pools.map((pool) => pool.labels),
      [['setup'], ['setup']],
    )
    // A master with no cloud setting, or one with no pools, migrates too.
    db.exec(`DELETE FROM settings WHERE area='cloud';
    UPDATE meta SET value='23' WHERE key='master_schema';`)
    migrateMaster(db)
    db.exec(`INSERT INTO settings(area,value,updated_at,updated_by) VALUES('cloud','{}',0,'test');
    UPDATE meta SET value='23' WHERE key='master_schema';`)
    migrateMaster(db)
    db.close()
  })

  it('schema 36 keeps every node and lets a worker have no slots', () => {
    const db = new DatabaseSync(path.join(root, 'no-slots.sqlite'))
    migrateMaster(db)
    // Back to schema 35, whose nodes table checked slots 1–64.
    db.exec(`DROP TABLE nodes;
    CREATE TABLE nodes (
      id INTEGER PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE,
      public_key TEXT NOT NULL,
      certificate_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('worker','host')),
      host TEXT NOT NULL,
      port INTEGER NOT NULL CHECK(port >= 0 AND port <= 65535),
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT '',
      labels TEXT NOT NULL DEFAULT '[]',
      version TEXT NOT NULL DEFAULT '',
      added_at INTEGER NOT NULL,
      last_seen INTEGER,
      removed INTEGER NOT NULL DEFAULT 0 CHECK(removed IN (0,1)),
      slots INTEGER NOT NULL DEFAULT 1 CHECK(slots BETWEEN 1 AND 64),
      workspace_roots TEXT NOT NULL DEFAULT '[]'
    ) STRICT;
    INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,type,labels,version,added_at,last_seen,removed,slots,workspace_roots) VALUES
      ('a','pa','ca','worker','h',1,'a','mac','["setup"]','1.0.0',5,6,0,2,'["/w"]'),
      ('b','pb','cb','host','h',2,'b','','[]','',7,NULL,1,1,'[]');
    UPDATE meta SET value='35' WHERE key='master_schema';`)
    assert.throws(() =>
      db.exec("UPDATE nodes SET slots=0 WHERE fingerprint='a'"),
    )
    migrateMaster(db)
    assert.deepEqual(
      db
        .prepare(
          'SELECT id,fingerprint,public_key,certificate_hash,role,host,port,name,type,labels,version,added_at,last_seen,removed,slots,workspace_roots FROM nodes ORDER BY id',
        )
        .all()
        .map((row) => ({ ...row })),
      [
        {
          id: 1,
          fingerprint: 'a',
          public_key: 'pa',
          certificate_hash: 'ca',
          role: 'worker',
          host: 'h',
          port: 1,
          name: 'a',
          type: 'mac',
          labels: '["setup"]',
          version: '1.0.0',
          added_at: 5,
          last_seen: 6,
          removed: 0,
          slots: 2,
          workspace_roots: '["/w"]',
        },
        {
          id: 2,
          fingerprint: 'b',
          public_key: 'pb',
          certificate_hash: 'cb',
          role: 'host',
          host: 'h',
          port: 2,
          name: 'b',
          type: '',
          labels: '[]',
          version: '',
          added_at: 7,
          last_seen: null,
          removed: 1,
          slots: 1,
          workspace_roots: '[]',
        },
      ],
    )
    db.exec("UPDATE nodes SET slots=0 WHERE fingerprint='a'")
    assert.throws(() =>
      db.exec("UPDATE nodes SET slots=65 WHERE fingerprint='a'"),
    )
    assert.throws(() =>
      db.exec("UPDATE nodes SET slots=-1 WHERE fingerprint='a'"),
    )
    db.close()
  })

  it('schema 47 lets a 2.0.0-dev.1 database at 45 that 1.2.2 took to 36 first have workers with no slots and unchanged backups, keeping each node, its mesh name and every backup run', () => {
    const db = new DatabaseSync(path.join(root, 'dev-1-no-slots.sqlite'))
    migrateMaster(db)
    // A 2.0.0-dev.1 database at 45 that 1.2.2 took to 36 first: its 45
    // never ran 1.2.2's 36 for 2.0's nodes (they still check slots 1–64,
    // with 41's mesh columns), and its own 36 was skipped, so backup_runs
    // has no digest.
    db.exec(`DROP TABLE nodes;
    CREATE TABLE nodes (
      id INTEGER PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE,
      public_key TEXT NOT NULL,
      certificate_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('worker','host')),
      host TEXT NOT NULL,
      port INTEGER NOT NULL CHECK(port >= 0 AND port <= 65535),
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT '',
      labels TEXT NOT NULL DEFAULT '[]',
      version TEXT NOT NULL DEFAULT '',
      added_at INTEGER NOT NULL,
      last_seen INTEGER,
      removed INTEGER NOT NULL DEFAULT 0 CHECK(removed IN (0,1)),
      slots INTEGER NOT NULL DEFAULT 1 CHECK(slots BETWEEN 1 AND 64),
      workspace_roots TEXT NOT NULL DEFAULT '[]'
    ) STRICT;
    ALTER TABLE nodes ADD COLUMN mesh_name TEXT;
    ALTER TABLE nodes ADD COLUMN mesh_port INTEGER;
    INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,type,labels,version,added_at,last_seen,removed,slots,workspace_roots,mesh_name,mesh_port) VALUES
      ('a','pa','ca','worker','h',1,'a','mac','["setup"]','2.0.0-dev.1',5,6,0,2,'["/w"]','a.mesh',9311),
      ('b','pb','cb','worker','h',2,'b','','[]','',7,NULL,0,1,'[]',NULL,NULL);
    DROP TABLE backup_runs;
    CREATE TABLE backup_runs (
      id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER,
      status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed')),
      kind TEXT NOT NULL DEFAULT 'commit' CHECK(kind IN ('commit','orphan')),
      commit_sha TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 1, auth TEXT
    ) STRICT;
    INSERT INTO backup_runs VALUES(3,1,2,'succeeded','commit','abc',NULL,1,'github');
    UPDATE meta SET value='45' WHERE key='master_schema';`)
    assert.throws(() =>
      db.exec("UPDATE nodes SET slots=0 WHERE fingerprint='a'"),
    )
    const nodes = (): Json[] =>
      db
        .prepare(
          'SELECT id,fingerprint,version,slots,workspace_roots,mesh_name,mesh_port FROM nodes ORDER BY id',
        )
        .all()
        .map((row) => ({ ...row }))
    const before = nodes()
    migrateMaster(db)
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as Json
      ).value,
      String(MASTER_SCHEMA),
    )
    assert.deepEqual(nodes(), before)
    assert.deepEqual(before[0], {
      id: 1,
      fingerprint: 'a',
      version: '2.0.0-dev.1',
      slots: 2,
      workspace_roots: '["/w"]',
      mesh_name: 'a.mesh',
      mesh_port: 9311,
    })
    db.exec("UPDATE nodes SET slots=0 WHERE fingerprint='a'")
    assert.throws(() =>
      db.exec("UPDATE nodes SET slots=65 WHERE fingerprint='a'"),
    )
    // One that 1.2.2 took to 36 before 2.0.0-dev.1 ran never had 37's
    // backup digest: 47 rebuilds backup_runs too, keeping its rows.
    assert.deepEqual(
      db
        .prepare('SELECT id,status,commit_sha,content_digest FROM backup_runs')
        .all()
        .map((row) => ({ ...row })),
      [{ id: 3, status: 'succeeded', commit_sha: 'abc', content_digest: null }],
    )
    db.prepare(
      "INSERT INTO backup_runs(started_at,status) VALUES(7,'unchanged')",
    ).run()
    // Replayed, 36 and 47 find nodes that allow 0 and leave them.
    const sql = (): string =>
      (
        db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='nodes'",
          )
          .get() as Json
      ).sql as string
    const rebuilt = sql()
    db.exec("UPDATE meta SET value='35' WHERE key='master_schema'")
    migrateMaster(db)
    assert.equal(sql(), rebuilt)
    assert.equal(
      (
        db
          .prepare("SELECT slots FROM nodes WHERE fingerprint='a'")
          .get() as Json
      ).slots,
      0,
    )
    db.close()
  })

  it('schema 47 keeps a 2.0.0-dev.1 database’s backup runs, their digests and unchanged runs, as they are', () => {
    const db = new DatabaseSync(path.join(root, 'dev-1-backups.sqlite'))
    migrateMaster(db)
    // A plain 2.0.0-dev.1 database at 45: its own 36 rebuilt backup_runs,
    // which hold digests and an unchanged run.
    db.exec(`
    INSERT INTO backup_runs(id,started_at,finished_at,status,kind,commit_sha,content_digest) VALUES
      (3,1,2,'succeeded','commit','abc','digest-3'),
      (4,5,6,'unchanged','commit','abc','digest-3');
    UPDATE meta SET value='45' WHERE key='master_schema';`)
    const runs = (): Json[] =>
      db
        .prepare(
          'SELECT id,started_at,finished_at,status,kind,commit_sha,error,attempts,auth,content_digest FROM backup_runs ORDER BY id',
        )
        .all()
        .map((row) => ({ ...row }))
    const before = runs()
    assert.deepEqual(
      before.map((run) => run.content_digest),
      ['digest-3', 'digest-3'],
    )
    migrateMaster(db)
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as Json
      ).value,
      String(MASTER_SCHEMA),
    )
    assert.deepEqual(runs(), before)
    db.close()
  })

  it('brings a 1.2.2 database at 36 up to the current schema: the backup digest, every 2.0 table and the mesh columns, keeping its nodes and backup runs', () => {
    const db = new DatabaseSync(path.join(root, 'release-1-2-2.sqlite'))
    migrateMaster(db)
    // Back to what 1.2.2 left at 36: nodes that allow 0 slots and no mesh
    // columns, 35's backup_runs with a run, and none of 2.0's tables.
    db.exec(`
    DROP TABLE test_restores; DROP TABLE test_snapshots;
    DROP TABLE test_machine_output; DROP TABLE test_machines;
    DROP TABLE ssh_certificates; DROP TABLE address_assignments;
    DROP TABLE test_storage; DROP TABLE mesh_ca; DROP TABLE mesh_certificates;
    DROP TABLE device_farm_sessions; DROP TABLE node_devices;
    DROP TABLE node_engines;
    ALTER TABLE nodes DROP COLUMN mesh_name;
    ALTER TABLE nodes DROP COLUMN mesh_port;
    ALTER TABLE api_keys DROP COLUMN permissions;
    INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,slots) VALUES
      ('a','pa','ca','worker','h',1,'a',5,0);
    DROP TABLE backup_runs;
    CREATE TABLE backup_runs (
      id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER,
      status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed')),
      kind TEXT NOT NULL DEFAULT 'commit' CHECK(kind IN ('commit','orphan')),
      commit_sha TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 1, auth TEXT
    ) STRICT;
    INSERT INTO backup_runs VALUES(3,1,2,'succeeded','commit','abc',NULL,1,'github');
    UPDATE meta SET value='36' WHERE key='master_schema';`)
    const nodesSql = (): string =>
      (
        db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='nodes'",
          )
          .get() as Json
      ).sql as string
    assert(nodesSql().includes('BETWEEN 0 AND 64'))
    // A copy of the table would get a new root page.
    const nodesPage = (): number =>
      (
        db
          .prepare(
            "SELECT rootpage FROM sqlite_master WHERE type='table' AND name='nodes'",
          )
          .get() as Json
      ).rootpage as number
    const page = nodesPage()
    migrateMaster(db)
    assert.equal(
      (
        db
          .prepare("SELECT value FROM meta WHERE key='master_schema'")
          .get() as Json
      ).value,
      String(MASTER_SCHEMA),
    )
    assert.deepEqual(
      (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('test_storage','test_machines','test_machine_output','ssh_certificates','address_assignments','mesh_ca','mesh_certificates','test_snapshots','test_restores','device_farm_sessions','node_devices','node_engines') ORDER BY name",
          )
          .all() as Json[]
      ).map((row) => row.name),
      [
        'address_assignments',
        'device_farm_sessions',
        'mesh_ca',
        'mesh_certificates',
        'node_devices',
        'node_engines',
        'ssh_certificates',
        'test_machine_output',
        'test_machines',
        'test_restores',
        'test_snapshots',
        'test_storage',
      ],
    )
    assert.deepEqual(
      db
        .prepare(
          'SELECT fingerprint,slots,mesh_name,mesh_port FROM nodes ORDER BY id',
        )
        .all()
        .map((row) => ({ ...row })),
      [{ fingerprint: 'a', slots: 0, mesh_name: null, mesh_port: null }],
    )
    assert.deepEqual(
      db
        .prepare('SELECT id,status,commit_sha,content_digest FROM backup_runs')
        .all()
        .map((row) => ({ ...row })),
      [{ id: 3, status: 'succeeded', commit_sha: 'abc', content_digest: null }],
    )
    db.prepare(
      "INSERT INTO backup_runs(started_at,status) VALUES(7,'unchanged')",
    ).run()
    assert(
      (db.prepare('PRAGMA table_info(api_keys)').all() as Json[]).some(
        (column) => column.name === 'permissions',
      ),
    )
    // Neither 36 nor 47 copied the nodes again: 1.2.2 already had.
    assert.equal(nodesPage(), page)
    db.close()
  })

  it('U18.10 schema 19 turns project_env and project_files into default variants and drops them', () => {
    const db = new DatabaseSync(path.join(root, 'variants.sqlite'))
    migrateMaster(db)
    const b64 = (text: string): string => Buffer.from(text).toString('base64')
    db.exec(`
    CREATE TABLE project_env (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL, value TEXT NOT NULL, secret INTEGER NOT NULL DEFAULT 1 CHECK(secret IN (0,1)),
      PRIMARY KEY(project_id, name)
    ) STRICT;
    CREATE TABLE project_files (
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      destination TEXT NOT NULL, contents TEXT NOT NULL, env TEXT,
      PRIMARY KEY(project_id, destination)
    ) STRICT;
    INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,created_at)
      VALUES(1,'pipe','Pipe','https://github.com/a/pipe','pipeline',60,0),
            (2,'scr','Scr','https://github.com/a/scr','script',60,0);
    INSERT INTO project_env VALUES(1,'API_TOKEN','tok',1),(2,'CONFIG','v',1),(2,'PLAIN','p',0);
    INSERT INTO project_files VALUES
      (1,'master/config.json','${b64('{"a":1}')}',NULL),
      (1,'keystore.jks','${Buffer.from([0, 255]).toString('base64')}','ANDROID_KEYSTORE'),
      (1,'API_TOKEN','${b64('x')}',NULL),
      (1,'X.file','${b64('y')}',NULL),
      (1,'a.json','${b64('{}')}','X'),
      (1,'X','${b64('z')}',NULL),
      (1,'me@x.json','${b64('{}')}',NULL),
      (1,'.git/hooks','${Buffer.from([0, 1]).toString('base64')}',NULL),
      (2,'CONFIG','${b64('{}')}','CONFIG_FILE');
    UPDATE meta SET value='18' WHERE key='master_schema';`)
    migrateMaster(db)
    assert.deepEqual(
      db
        .prepare(
          'SELECT project_id,name,kind,configs,text,masked,path_env,destination,bytes FROM project_secrets ORDER BY project_id,name',
        )
        .all()
        .map((row) => Object.values(row)),
      [
        [1, 'ANDROID_KEYSTORE', 'file', '', 0, 1, 'ANDROID_KEYSTORE', null, 2],
        [1, 'API_TOKEN', 'value', '', 1, 1, null, null, 3],
        [1, 'API_TOKEN.file', 'file', '', 1, 1, null, null, 1],
        // Files with a variable first: a.json takes X, so the file named X gains .file,
        // past X.file, which a file already holds.
        [1, 'X', 'file', '', 1, 1, 'X', null, 2],
        [1, 'X.file', 'file', '', 1, 1, null, null, 1],
        [1, 'X.file.file', 'file', '', 1, 1, null, null, 1],
        [1, '_git/hooks', 'file', '', 0, 1, null, null, 2],
        [1, 'master/config.json', 'file', '', 1, 1, null, null, 7],
        [1, 'me_x.json', 'file', '', 1, 1, null, null, 2],
        [2, 'CONFIG', 'value', '', 1, 1, null, null, 1],
        [2, 'CONFIG.file', 'file', '', 1, 1, 'CONFIG_FILE', 'CONFIG', 2],
        [2, 'PLAIN', 'value', '', 1, 0, null, null, 1],
      ],
    )
    assert.equal(
      db
        .prepare(
          "SELECT COUNT(*) n FROM sqlite_master WHERE name IN ('project_env','project_files')",
        )
        .get()!.n,
      0,
    )
    db.close()
  })

  it('U3.1 schema 16 keeps every cloud host as a host and allows a worker row with its type and labels', () => {
    const db = new DatabaseSync(path.join(root, 'nodes.sqlite'))
    migrateMaster(db)
    db.exec(`INSERT INTO cloud_hosts(name,account,provider,region,size,image,fingerprint,state,version,created_at,updated_at,certificate_at,space_bucket,space_owned)
      VALUES('h','do','digitalocean','sfo3','s-1vcpu-1gb','ubuntu-24-04-x64','fp','ready','0.2.0',1,2,3,'b',1)`)
    const host = db.prepare('SELECT * FROM cloud_hosts').get() as Record<
      string,
      unknown
    >
    assert.equal(host.role, 'host')
    assert.equal(host.node_type, null)
    assert.equal(host.labels, '[]')
    assert.equal(host.space_owned, 1)
    db.exec(`INSERT INTO cloud_hosts(name,account,provider,region,size,image,state,role,node_type,labels,created_at,updated_at)
      VALUES('n','do','digitalocean','sfo3','s-1vcpu-1gb','ubuntu-24-04-x64','creating','worker','linux-x86','["e2e"]',1,1)`)
    assert.throws(() =>
      db.exec(`INSERT INTO cloud_hosts(name,account,provider,region,size,image,state,role,created_at,updated_at)
        VALUES('x','do','digitalocean','sfo3','s','i','creating','pool',1,1)`),
    )
    // Names are unique across hosts and nodes.
    assert.throws(() =>
      db.exec(`INSERT INTO cloud_hosts(name,account,provider,region,size,image,state,role,created_at,updated_at)
        VALUES('h','do','digitalocean','sfo3','s','i','creating','worker',1,1)`),
    )
    db.close()
  })

  it('imports the current deployment with IDs, roles, addresses, keys and projects', async () => {
    const fixture = deploymentFixture(root)
    const db = new DatabaseSync(path.join(root, 'master.sqlite'), {
      enableForeignKeyConstraints: true,
    })
    const database = new MasterDatabase(db)
    const summary = importDeployment(database, fixture)
    assert.deepEqual(
      { ...summary, adminKeys: summary.adminKeys.length },
      {
        accounts: 5,
        addresses: 5,
        invitedTesters: 1,
        groups: 1,
        apps: 3,
        channels: 2,
        builds: 3,
        devices: 1,
        keys: { admin: 1, developer: 1, uploadSkipped: 1 },
        projects: 2,
        branchRules: 4,
        adminKeys: 1,
        skippedAddresses: 1,
      },
    )
    const role = (id: number): string =>
      (
        db.prepare('SELECT role FROM accounts WHERE id=?').get(id) as {
          role: string
        }
      ).role
    assert.equal(role(fixture.accounts.admin), 'admin')
    assert.equal(role(fixture.accounts.both), 'admin')
    assert.equal(role(fixture.accounts.tester), 'tester')
    assert.equal(role(fixture.accounts.neither), 'tester')
    const addresses = db
      .prepare(
        'SELECT account_id,email FROM account_emails ORDER BY account_id,position',
      )
      .all()
    assert.deepEqual(
      addresses.map((row) => [row.account_id, row.email]),
      [
        [fixture.accounts.admin, 'admin@example.test'],
        [fixture.accounts.tester, 'tester@example.test'],
        [fixture.accounts.tester, 'tester.okta@example.test'],
        [fixture.accounts.neither, 'waiting@example.test'],
        [6, 'invited@example.test'],
      ],
    )
    // The invited tester exists with that address and no group.
    assert.equal(
      (
        db.prepare('SELECT role FROM accounts WHERE id=6').get() as {
          role: string
        }
      ).role,
      'tester',
    )
    const members = db
      .prepare('SELECT account_id FROM group_members ORDER BY account_id')
      .all()
      .map((row) => row.account_id)
    assert.deepEqual(members, [
      fixture.accounts.tester,
      fixture.accounts.both,
      fixture.accounts.disabled,
    ])
    // The group holds the deployment's existing apps.
    assert.equal(
      Number(
        (db.prepare('SELECT COUNT(*) n FROM group_apps').get() as { n: number })
          .n,
      ),
      2,
    )
    // Sessions stay with the host; device and build rows keep their IDs.
    assert.equal(
      Number(
        (db.prepare('SELECT COUNT(*) n FROM sessions').get() as { n: number })
          .n,
      ),
      0,
    )
    assert.equal(
      Number(
        (db.prepare('SELECT COUNT(*) n FROM identities').get() as { n: number })
          .n,
      ),
      0,
    )
    assert.deepEqual(
      db
        .prepare('SELECT id,build_number FROM builds ORDER BY id')
        .all()
        .map((row) => row.id),
      [1, 2, 3],
    )
    assert.equal(
      (
        db.prepare('SELECT channel_key FROM channels WHERE id=1').get() as {
          channel_key: string
        }
      ).channel_key,
      'ios-key',
    )
    assert.equal(
      (db.prepare('SELECT name FROM account_devices').get() as { name: string })
        .name,
      'My iPhone',
    )
    // Imported keys keep their digests, so each still authenticates; upload
    // keys stay behind, since the cluster publishes only through ctx.publish.
    const keys = new MasterKeys(database)
    assert.equal(keys.authenticate(fixture.tokens.upload), undefined)
    assert.equal(summary.keys.uploadSkipped, 1)
    assert.equal(keys.authenticate(fixture.tokens.admin)!.role, 'admin')
    const builder = keys.authenticate(fixture.tokens.builder)!
    assert.deepEqual(
      [builder.role, builder.format, builder.id],
      ['developer', 'builder', fixture.builderKeyId],
    )
    assert.equal(summary.adminKeys[0]!.name, 'admin key')
    // Builder apps became script projects with their secrets byte for byte.
    const project = db
      .prepare("SELECT * FROM projects WHERE slug='app.example.fixture'")
      .get()!
    assert.deepEqual(
      [
        project.format,
        project.repository,
        project.entrypoint,
        project.default_branch,
        JSON.parse(String(project.script)),
      ],
      [
        'script',
        'https://github.com/example/fixture.git',
        'tools/Masonfile.ts',
        'develop',
        { workspace: 'git-worktrees', platforms: ['ios', 'android'] },
      ],
    )
    // The app's environment and files become the script project's default variants.
    assert.deepEqual(
      db
        .prepare(
          "SELECT name,contents,masked FROM project_secrets WHERE project_id=? AND kind='value' ORDER BY name",
        )
        .all(project.id as number)
        .map((row) => [row.name, row.contents, row.masked]),
      [
        ['APP_SERVER_URL', 'https://example.test', 0],
        ['SIGNING_TOKEN', 'tok=en/+value', 1],
      ],
    )
    const file = db
      .prepare(
        "SELECT * FROM project_secrets WHERE project_id=? AND kind='file'",
      )
      .get(project.id as number)!
    assert.equal(
      Buffer.from(String(file.contents), 'base64').toString(),
      '{"secret":1}',
    )
    assert.equal(file.path_env, 'DEPLOY_CONFIG_FILE')
    assert.equal(file.destination, file.name)
    assert.equal(file.configs, '')
    assert.deepEqual(
      db
        .prepare(
          'SELECT pattern,mode FROM branch_rules WHERE project_id=? ORDER BY position',
        )
        .all(project.id as number)
        .map((row) => [row.pattern, row.mode]),
      [
        ['develop', 'automatic'],
        ['master', 'automatic'],
        ['**', 'request'],
      ],
    )
    // A builder app with no distribution app gets one, owned by its project.
    const owned = db
      .prepare(
        "SELECT a.slug FROM project_apps pa JOIN apps a ON a.id=pa.app_id JOIN projects p ON p.id=pa.project_id WHERE p.slug='app.example.newapp'",
      )
      .get()!
    assert.equal(owned.slug, 'app.example.newapp')
    // A second import, or one into a used database, is refused.
    assert.throws(() => importDeployment(database, fixture), ImportRefused)
    db.close()
  })

  it('refuses to import from an old distribution schema or an unknown builder', () => {
    const fixture = deploymentFixture(root)
    const old = path.join(root, 'old.sqlite')
    writeFileSync(old, readFileSync(fixture.distribution))
    const oldDb = new DatabaseSync(old)
    oldDb.exec('PRAGMA user_version=6')
    oldDb.close()
    const db = new DatabaseSync(path.join(root, 'master.sqlite'))
    const database = new MasterDatabase(db)
    assert.throws(
      () => importDeployment(database, { ...fixture, distribution: old }),
      /schema 6/,
    )
    // A deployment at 7 (before variants) or 8 imports; its builds are default variants.
    const seven = path.join(root, 'seven.sqlite')
    writeFileSync(seven, readFileSync(fixture.distribution))
    const sevenDb = new DatabaseSync(seven)
    // Schema 7's builds table: no variant or run columns.
    sevenDb.exec(`PRAGMA foreign_keys=OFF;
      CREATE TABLE builds_v7 AS SELECT id,app_id,channel_id,platform,branch,commit_hash,version,build_number,bundle_id,format,digest,size,file_key,published_at,expires_at,state,deleted_at,changelog,source,custom_fields FROM builds;
      DROP TABLE builds;
      ALTER TABLE builds_v7 RENAME TO builds;
      PRAGMA user_version=7`)
    const sevenBuilds = Number(
      (sevenDb.prepare('SELECT COUNT(*) n FROM builds').get() as { n: number })
        .n,
    )
    assert(sevenBuilds > 0)
    sevenDb.close()
    const fresh = new MasterDatabase(
      new DatabaseSync(path.join(root, 'master-seven.sqlite')),
    )
    importDeployment(fresh, { ...fixture, distribution: seven })
    assert.deepEqual(
      fresh.db
        .prepare('SELECT DISTINCT variant FROM builds')
        .all()
        .map((row) => row.variant),
      [''],
    )
    assert.equal(
      Number(
        (
          fresh.db.prepare('SELECT COUNT(*) n FROM builds').get() as {
            n: number
          }
        ).n,
      ),
      sevenBuilds,
    )
    fresh.db.close()
    const builder = new DatabaseSync(fixture.builder)
    builder.exec('UPDATE builder_meta SET version=2')
    builder.close()
    assert.throws(() => importDeployment(database, fixture), /Unknown builder/)
    db.close()
  })

  it('sets up the first admin through a running master or a stopped one, once', async () => {
    const node = await master()
    const code = path.join(node.dir, 'setup-code')
    assert(existsSync(code))
    assert.equal(node.status().setup, 'waiting')
    const keyFile = path.join(root, 'admin.key')
    const piped = io({ stdin: async () => 'Correct-Horse-9\n' })
    assert.equal(
      await nodeMain(
        [
          'setup',
          '--data',
          node.dir,
          '--username',
          'paul',
          '--password-stdin',
          '--api-key-out',
          keyFile,
        ],
        piped,
      ),
      0,
    )
    assert.deepEqual(piped.lines, [
      'Created admin paul; this master is now set up.',
      `Admin API key written to ${keyFile}`,
    ])
    assert.equal(statSync(keyFile).mode & 0o777, 0o600)
    assert(!existsSync(code))
    assert.equal(node.status().setup, 'configured')
    const token = readFileSync(keyFile, 'utf8').trim()
    const keys = await api(node, 'GET', '/api/v2/keys', token)
    assert.equal(keys.status, 200)
    assert.equal(keys.json[0].role, 'admin')
    // The password is stored as two Argon2id hashes.
    const db = node.databases.get('master.sqlite')!
    const row = db
      .prepare("SELECT * FROM accounts WHERE username='paul'")
      .get()!
    assert.deepEqual([row.role, row.is_admin], ['admin', 1])
    const record = readPasswordRecord(String(row.password))!
    assert.equal(record.server.iterations, record.client.iterations * 4)
    assert.notEqual(record.server.salt, record.client.salt)
    assert.equal(
      await passwordMatches(
        await clientPasswordHash('Correct-Horse-9', record.client),
        String(row.password),
      ),
      true,
    )
    assert.equal(
      await passwordMatches(
        await clientPasswordHash('Wrong-Horse-9', record.client),
        String(row.password),
      ),
      false,
    )
    assert.equal(await passwordMatches('ab'.repeat(32), 'not a record'), false)
    const again = io({ stdin: async () => 'Correct-Horse-9' })
    assert.equal(
      await nodeMain(
        [
          'setup',
          '--data',
          node.dir,
          '--username',
          'other',
          '--password-stdin',
        ],
        again,
      ),
      1,
    )
    assert.match(again.errors[0]!, /already set up/)
    await node.close()
    assert.equal(statusFromFiles(node.dir).setup, 'configured')
    // Against a stopped, never-started master the command works directly.
    const fresh = io({ stdin: async () => 'Another-Horse-7' })
    assert.equal(
      await nodeMain(
        [
          'setup',
          '--data',
          path.join(root, 'fresh'),
          '--username',
          'ops',
          '--password-stdin',
        ],
        fresh,
      ),
      0,
    )
    assert.equal(statusFromFiles(path.join(root, 'fresh')).setup, 'configured')
    const second = io({ stdin: async () => 'Another-Horse-7' })
    assert.equal(
      await nodeMain(
        [
          'setup',
          '--data',
          path.join(root, 'fresh'),
          '--username',
          'ops2',
          '--password-stdin',
        ],
        second,
      ),
      1,
    )
    for (const [argv, message] of [
      [['setup', '--username', 'x'], /Usage/],
      [['setup', '--username', 'bad name', '--password-stdin'], /username/],
      [
        [
          'setup',
          '--username',
          'x',
          '--password-stdin',
          '--api-key-out',
          keyFile,
        ],
        /already exists/,
      ],
    ] as const) {
      const bad = io({ stdin: async () => 'Correct-Horse-9' })
      assert.equal(
        await nodeMain([...argv, '--data', path.join(root, 'x')], bad),
        1,
      )
      assert.match(bad.errors[0]!, message)
    }
    const weak = io({ stdin: async () => 'short' })
    assert.equal(
      await nodeMain(
        [
          'setup',
          '--data',
          path.join(root, 'w'),
          '--username',
          'x',
          '--password-stdin',
        ],
        weak,
      ),
      1,
    )
    assert.match(weak.errors[0]!, /at least 8 characters/)
  })

  it('refuses raw passwords, taken usernames and a second admin by direct call', async () => {
    const db = new DatabaseSync(path.join(root, 'master.sqlite'))
    const database = new MasterDatabase(db)
    const keys = new MasterKeys(database)
    await assert.rejects(
      createFirstAdmin(database, keys, { username: 'x', password: 'raw' }),
      /client password hash/,
    )
    db.prepare(
      "INSERT INTO accounts(name,username,role,created_at) VALUES('Imported','paul','tester',1)",
    ).run()
    await assert.rejects(
      createFirstAdmin(database, keys, await setupRequest('PAUL')),
      /taken/,
    )
    const made = await createFirstAdmin(
      database,
      keys,
      await setupRequest('ops', 'Correct-Horse-9', false),
    )
    assert.equal(made.token, undefined)
    await assert.rejects(
      createFirstAdmin(database, keys, await setupRequest('ops2')),
      /already set up/,
    )
    assert.equal(
      decoyParameters('nobody', 'secret').salt,
      decoyParameters('nobody', 'secret').salt,
    )
    assert.notEqual(
      decoyParameters('nobody', 'secret').salt,
      decoyParameters('somebody', 'secret').salt,
    )
    db.close()
  })

  it('imports only into a stopped master, from the command line', async () => {
    const fixture = deploymentFixture(root)
    const data = path.join(root, 'import')
    const result = io()
    assert.equal(
      await nodeMain(
        [
          'import',
          '--data',
          data,
          '--distribution',
          fixture.distribution,
          '--builder',
          fixture.builder,
        ],
        result,
      ),
      0,
    )
    assert.equal(JSON.parse(result.lines.join('\n')).projects, 2)
    const node = await master('import')
    try {
      const busy = io()
      assert.equal(
        await nodeMain(
          [
            'import',
            '--data',
            data,
            '--distribution',
            fixture.distribution,
            '--builder',
            fixture.builder,
          ],
          busy,
        ),
        1,
      )
      assert.match(busy.errors[0]!, /Another Mason process/)
      // Imported accounts are not local admins, so the master still needs setup.
      assert.equal(node.status().setup, 'waiting')
    } finally {
      await node.close()
    }
    const again = io()
    assert.equal(
      await nodeMain(
        [
          'import',
          '--data',
          data,
          '--distribution',
          fixture.distribution,
          '--builder',
          fixture.builder,
        ],
        again,
      ),
      1,
    )
    assert.match(again.errors[0]!, /empty master database/)
    for (const argv of [
      ['import', '--distribution', fixture.distribution],
      ['import', '--distribution', 'missing', '--builder', 'missing'],
    ]) {
      const bad = io()
      assert.equal(await nodeMain([...argv, '--data', data], bad), 1)
    }
    const worker = io()
    await withStoppedMaster(path.join(root, 'plain'), () => undefined)
    assert.equal(statusFromFiles(path.join(root, 'plain')).role, 'master')
    void worker
  })

  it('creates, scopes and revokes API keys no higher than their creator', async () => {
    const node = await master()
    try {
      const { token: admin } = await createFirstAdmin(
        node.master!.database,
        node.master!.keys,
        await setupRequest(),
      )
      const create = async (
        key: string,
        body: unknown,
      ): Promise<{ status: number; json: Json }> =>
        await api(node, 'POST', '/api/v2/keys', key, body)
      const manager = await create(admin!, { role: 'manager', name: 'ops' })
      assert.equal(manager.status, 201)
      assert.match(manager.json.token, /^mason_v1_[a-f0-9]{32}\./)
      const developer = await create(admin!, {
        role: 'developer',
        projects: ['fixtures'],
        branches: ['feature/*'],
      })
      assert.deepEqual(
        [developer.json.projects, developer.json.branches],
        [['fixtures'], ['feature/*']],
      )
      // The token is shown once; the list holds neither tokens nor hashes.
      const list = await api(node, 'GET', '/api/v2/keys', admin)
      assert(
        list.json.every(
          (key: Record<string, unknown>) =>
            key.token == null && key.hash == null,
        ),
      )
      assert.equal(
        (await create(manager.json.token, { role: 'admin' })).status,
        403,
      )
      assert.equal(
        (await create(developer.json.token, { role: 'manager' })).status,
        403,
      )
      // A scoped key makes keys only within its own scopes.
      assert.equal(
        (await create(developer.json.token, { role: 'tester' })).status,
        403,
      )
      assert.equal(
        (
          await create(developer.json.token, {
            role: 'tester',
            projects: ['fixtures'],
            branches: ['feature/*'],
          })
        ).status,
        201,
      )
      assert.equal(
        (
          await create(developer.json.token, {
            role: 'tester',
            projects: ['other'],
            branches: ['feature/*'],
          })
        ).status,
        403,
      )
      const tester = await create(admin!, { role: 'tester' })
      assert.equal(
        (await create(tester.json.token, { role: 'tester' })).status,
        403,
      )
      assert.equal(
        (await api(node, 'GET', '/api/v2/keys', developer.json.token)).status,
        403,
      )
      // The cluster has no upload keys: publishing goes through ctx.publish.
      const refused = await create(admin!, { role: 'upload' })
      assert.equal(refused.status, 400)
      assert.match(
        JSON.stringify(refused.json),
        /Expected a role: admin, manager, developer or tester/,
      )
      assert.equal(
        (await create(admin!, { role: 'developer', expiresAt: 1 })).status,
        400,
      )
      assert.equal((await create(admin!, { role: 'emperor' })).status, 400)
      // Revocation takes effect on the next request.
      assert.equal(
        (
          await api(
            node,
            'DELETE',
            `/api/v2/keys/${manager.json.id}`,
            developer.json.token,
          )
        ).status,
        403,
      )
      assert.equal(
        (await api(node, 'DELETE', `/api/v2/keys/${manager.json.id}`, admin))
          .status,
        200,
      )
      assert.equal(
        (await api(node, 'GET', '/api/v2/keys', manager.json.token)).status,
        401,
      )
      assert.equal(
        (await api(node, 'DELETE', '/api/v2/keys/nope', admin)).status,
        404,
      )
      const adminKey = (await create(admin!, { role: 'admin' })).json
      const secondManager = (await create(admin!, { role: 'manager' })).json
      assert.equal(
        (
          await api(
            node,
            'DELETE',
            `/api/v2/keys/${adminKey.id}`,
            secondManager.token,
          )
        ).status,
        403,
      )
      assert.equal((await api(node, 'GET', '/api/v2/keys')).status, 401)
      assert.equal(
        (await api(node, 'GET', '/api/v2/keys', 'mason_v1_nonsense')).status,
        401,
      )
      assert.equal(
        (await api(node, 'GET', '/api/v2/elsewhere', admin)).status,
        404,
      )
      // Expired keys stop working. The clock is the test's own, so a slow
      // write cannot use up the key's time before its first use.
      let now = Date.now()
      const keys = new MasterKeys(
        new MasterDatabase(node.master!.database.db, () => now),
      )
      const soon = keys.create(localOperator, {
        role: 'developer',
        expiresAt: now + 50,
      })
      assert(keys.authenticate(soon.token) != null)
      now += 50
      assert.equal(keys.authenticate(soon.token), undefined)
      assert.equal(keys.authenticate(42), undefined)
      // The operator makes keys through the control socket.
      const made = (await controlRequest(node.dir, 'keys.create', {
        role: 'developer',
        name: 'ci',
        projects: ['fixtures'],
        branches: ['master'],
      })) as Json
      assert.equal(made.role, 'developer')
      assert.equal(made.name, 'ci')
      assert.match(made.token, /^mason_v1_[a-f0-9]{32}\./)
      assert.equal(keys.authenticate(made.token)!.name, 'ci')
      assert.equal(keys.authenticate(made.token)!.id, made.id)
      const listed = (await controlRequest(node.dir, 'keys.list')) as Json[]
      assert(
        listed.some(
          (key) =>
            key.id === made.id && key.role === 'developer' && key.name === 'ci',
        ),
      )
      assert(listed.some((key) => key.revoked))
      assert.equal(
        await controlRequest(node.dir, 'keys.revoke', { id: made.id }),
        null,
      )
      assert.equal(keys.authenticate(made.token), undefined)
      const moved = io()
      assert.equal(
        await nodeMain(['keys', 'frob', '--data', node.dir], moved),
        1,
      )
      assert.deepEqual(moved.errors, [
        '`keys` is a mason command now: run `mason keys …`',
      ])
      const audit = node.databases
        .get('master.sqlite')!
        .prepare(
          "SELECT via FROM audit WHERE action='key.create' ORDER BY id DESC",
        )
        .get()!
      assert.equal(audit.via, 'local operator')
    } finally {
      await node.close()
    }
  })

  it('serves settings areas to admins and managers with write-only secrets', async () => {
    const node = await master()
    try {
      const changes: unknown[] = []
      node.master!.settings.register('example', {
        secrets: ['token'],
        validate(input, previous) {
          const value = (input ?? {}) as Record<string, unknown>
          if (
            typeof value.url !== 'string' ||
            !value.url.startsWith('https://')
          )
            throw new Error('url must be https')
          const token = keepSecret(value.token, previous?.token, (raw) => {
            if (typeof raw !== 'string')
              throw new Error('token must be a string')
            return raw
          })
          return { url: value.url, ...(token == null ? {} : { token }) }
        },
        changed: (value) => {
          changes.push(value)
        },
      })
      assert.throws(
        () =>
          node.master!.settings.register('Bad-Name', {
            validate: (x) => x as never,
          }),
        /Invalid area/,
      )
      assert(node.master!.settings.names().includes('example'))
      const { token: admin } = await createFirstAdmin(
        node.master!.database,
        node.master!.keys,
        await setupRequest(),
      )
      const keys = node.master!.keys
      const manager = keys.create(localOperator, { role: 'manager' }).token
      const developer = keys.create(localOperator, { role: 'developer' }).token
      const tester = keys.create(localOperator, { role: 'tester' }).token
      assert.deepEqual(
        (await api(node, 'GET', '/api/v2/settings/example', admin)).json,
        { token: { set: false } },
      )
      const set = await api(node, 'PUT', '/api/v2/settings/example', manager, {
        url: 'https://a.example',
        token: 's3cret',
      })
      assert.equal(set.status, 200)
      assert.deepEqual(set.json, {
        url: 'https://a.example',
        token: { set: true },
      })
      assert.deepEqual(changes, [{ url: 'https://a.example', token: 's3cret' }])
      const kept = await api(node, 'PUT', '/api/v2/settings/example', admin, {
        url: 'https://b.example',
        token: { keep: true },
      })
      assert.deepEqual(kept.json, {
        url: 'https://b.example',
        token: { set: true },
      })
      assert.equal(node.master!.settings.value('example')!.token, 's3cret')
      for (const key of [developer, tester]) {
        assert.equal(
          (await api(node, 'GET', '/api/v2/settings/example', key)).status,
          403,
        )
        assert.equal(
          (
            await api(node, 'PUT', '/api/v2/settings/example', key, {
              url: 'https://c.example',
            })
          ).status,
          403,
        )
      }
      const invalid = await api(
        node,
        'PUT',
        '/api/v2/settings/example',
        admin,
        { url: 'http://insecure' },
      )
      assert.equal(invalid.status, 400)
      assert.equal(
        node.master!.settings.value('example')!.url,
        'https://b.example',
      )
      assert.equal(
        (
          await api(node, 'PUT', '/api/v2/settings/example', admin, {
            url: 'https://d.example',
            token: 5,
          })
        ).status,
        400,
      )
      assert.equal(
        (await api(node, 'GET', '/api/v2/settings/missing', admin)).status,
        404,
      )
      const fresh = await master('fresh')
      try {
        fresh.master!.settings.register('example', {
          validate: (input) => input as Record<string, unknown>,
          secrets: ['token'],
        })
        assert.throws(
          () =>
            fresh.master!.settings.set(localOperator, 'example', {
              token: { keep: true },
              x: keepSecret({ keep: true }, undefined, String),
            }),
          /No stored value/,
        )
      } finally {
        await fresh.close()
      }
      assert.equal(
        (await api(node, 'PUT', '/api/v2/settings/example', admin, '{bad json'))
          .status,
        400,
      )
      const audit = node.databases
        .get('master.sqlite')!
        .prepare(
          "SELECT via FROM audit WHERE action='settings.set' ORDER BY id",
        )
        .all()
        .map((row) => row.via)
      assert.equal(audit.length, 2)
      // The control socket goes through the same validator.
      const stored = (await controlRequest(node.dir, 'settings.set', {
        area: 'example',
        value: { url: 'https://cli.example', token: { keep: true } },
      })) as Json
      assert.equal(stored.url, 'https://cli.example')
      await assert.rejects(
        controlRequest(node.dir, 'settings.set', {
          area: 'example',
          value: { url: 'ftp://no' },
        }),
        /https/,
      )
      assert.deepEqual(
        await controlRequest(node.dir, 'settings.get', { area: 'example' }),
        {
          url: 'https://cli.example',
          token: { set: true },
        },
      )
      const moved = io()
      assert.equal(
        await nodeMain(
          ['settings', 'get', 'example', '--data', node.dir],
          moved,
        ),
        1,
      )
      assert.deepEqual(moved.errors, [
        '`settings` is a mason command now: run `mason settings …`',
      ])
      assert.equal(
        node.databases
          .get('master.sqlite')!
          .prepare(
            "SELECT via FROM audit WHERE action='settings.set' ORDER BY id DESC",
          )
          .get()!.via,
        'local operator',
      )
    } finally {
      await node.close()
    }
  })

  it('adds nodes over HTTP with a manager or admin key', async () => {
    const node = await master()
    const worker = await startNode(
      {
        role: 'worker',
        data: path.join(root, 'w'),
        port: 0,
        linkPort: 0,
        listen: '127.0.0.1',
        heartbeatMs: 0,
      },
      quiet,
    )
    try {
      const { token: admin } = await createFirstAdmin(
        node.master!.database,
        node.master!.keys,
        await setupRequest(),
      )
      const developer = node.master!.keys.create(localOperator, {
        role: 'developer',
      }).token
      const key = worker.pairing!.key()!
      const address = `127.0.0.1:${worker.link!.port}`
      assert.equal(
        (await api(node, 'POST', '/api/v2/nodes', developer, { address, key }))
          .status,
        403,
      )
      assert.equal(
        (await api(node, 'POST', '/api/v2/nodes', admin, { address })).status,
        400,
      )
      const added = await api(node, 'POST', '/api/v2/nodes', admin, {
        address,
        key,
      })
      assert.equal(added.status, 201)
      assert.equal(added.json.fingerprint, worker.identity.fingerprint)
      assert.equal(
        (await api(node, 'POST', '/api/v2/nodes', admin, { address, key }))
          .status,
        409,
      )
      assert.equal(
        (await api(node, 'GET', '/api/v2/nodes', admin)).json.length,
        1,
      )
      assert.equal(
        (await api(node, 'GET', '/api/v2/nodes', developer)).status,
        403,
      )
      const other = await startNode(
        {
          role: 'worker',
          data: path.join(root, 'w2'),
          port: 0,
          linkPort: 0,
          listen: '127.0.0.1',
          heartbeatMs: 0,
        },
        quiet,
      )
      try {
        const wrong = other
          .pairing!.key()!
          .replace(/\.[^.]+$/, '.' + 'Z'.repeat(43))
        assert.equal(
          (
            await api(node, 'POST', '/api/v2/nodes', admin, {
              address: `127.0.0.1:${other.link!.port}`,
              key: wrong,
            })
          ).status,
          502,
        )
        // Paired with its type and labels: a dedicated node never carries setup.
        const otherAddress = `127.0.0.1:${other.link!.port}`
        const refused = await api(node, 'POST', '/api/v2/nodes', admin, {
          address: otherAddress,
          key: other.pairing!.key(),
          labels: ['not a label'],
        })
        assert.equal(refused.status, 400)
        assert.match(String(refused.json.error), /letters, digits/)
        assert.equal(
          (await api(node, 'GET', '/api/v2/nodes', admin)).json.length,
          1,
          'a refused assignment pairs nothing',
        )
        const signer = await api(node, 'POST', '/api/v2/nodes', admin, {
          address: otherAddress,
          key: other.pairing!.key(),
          name: 'signer',
          type: 'android-signer',
          labels: ['android-signing'],
        })
        assert.equal(signer.status, 201, JSON.stringify(signer.json))
        assert.deepEqual(
          [signer.json.name, signer.json.type, signer.json.labels],
          ['signer', 'android-signer', ['android-signing']],
        )
      } finally {
        await other.close()
      }
      // Its name, type, labels and slots change over HTTP.
      const route = `/api/v2/nodes/${encodeURIComponent(added.json.fingerprint)}`
      assert.equal(
        (await api(node, 'PUT', route, developer, { labels: [] })).status,
        403,
      )
      const set = await api(node, 'PUT', route, admin, {
        name: 'alpha',
        type: 'linux',
        labels: ['setup', 'fast', 'fast'],
        slots: 3,
      })
      assert.equal(set.status, 200, JSON.stringify(set.json))
      assert.deepEqual(
        [set.json.name, set.json.type, set.json.labels, set.json.slots],
        ['alpha', 'linux', ['setup', 'fast'], 3],
      )
      // A field left out is kept; one that fails is refused, with nothing written.
      const atomic = await api(node, 'PUT', route, admin, {
        slots: 5,
        labels: ['bad label'],
      })
      assert.equal(atomic.status, 400)
      const kept = (await api(node, 'GET', '/api/v2/nodes', admin)).json.find(
        (entry: Json) => entry.fingerprint === added.json.fingerprint,
      )
      assert.deepEqual(
        [kept.name, kept.labels, kept.slots],
        ['alpha', ['setup', 'fast'], 3],
      )
      // No slots disables a worker; fewer, more or a fraction is refused.
      const disabled = await api(node, 'PUT', route, admin, { slots: 0 })
      assert.equal(disabled.status, 200)
      assert.equal(disabled.json.slots, 0)
      await api(node, 'PUT', route, admin, { slots: 3 })
      for (const body of [
        { slots: -1 },
        { slots: 65 },
        { slots: 1.5 },
        { name: '' },
        { labels: 'setup' },
        { labels: Array.from({ length: 21 }, (_, i) => `l${i}`) },
        { workspaceRoots: ['relative'] },
        { role: 'host' },
        { key: 'mason1:x' },
        { address: '127.0.0.1:1' },
        { name: 'x'.repeat(129) },
        { name: 'line\nbreak' },
        { name: '   ' },
      ])
        assert.equal(
          (await api(node, 'PUT', route, admin, body)).status,
          400,
          JSON.stringify(body),
        )
      // A name is what a person reads: spaces and other punctuation are fine.
      const named = await api(node, 'PUT', route, admin, {
        name: 'Build signer (mason-node)',
      })
      assert.equal(named.status, 200, JSON.stringify(named.json))
      assert.equal(named.json.name, 'Build signer (mason-node)')
      // A host takes only a name: pairing it with a worker's fields is
      // refused before it pairs, so it can still pair with a name alone.
      const host = await startNode(
        {
          role: 'host',
          data: path.join(root, 'h'),
          port: 0,
          linkPort: 0,
          listen: '127.0.0.1',
          heartbeatMs: 0,
        },
        quiet,
      )
      try {
        const hostAddress = `127.0.0.1:${host.link!.port}`
        const labelled = await api(node, 'POST', '/api/v2/nodes', admin, {
          address: hostAddress,
          key: host.pairing!.key(),
          labels: ['android-signing'],
        })
        assert.equal(labelled.status, 400, JSON.stringify(labelled.json))
        assert.match(String(labelled.json.error), /A host takes only a name/)
        const paired = await api(node, 'POST', '/api/v2/nodes', admin, {
          address: hostAddress,
          key: host.pairing!.key(),
          name: 'builds',
        })
        assert.equal(paired.status, 201, JSON.stringify(paired.json))
        assert.equal(paired.json.role, 'host')
        const hostRoute = `/api/v2/nodes/${encodeURIComponent(paired.json.fingerprint)}`
        for (const body of [
          { labels: ['fast'] },
          { type: 'linux' },
          { slots: 2 },
        ]) {
          const refused = await api(node, 'PUT', hostRoute, admin, body)
          assert.equal(refused.status, 400, JSON.stringify(body))
          assert.match(String(refused.json.error), /A host takes only a name/)
        }
        const renamed = await api(node, 'PUT', hostRoute, admin, {
          name: 'Public builds',
        })
        assert.equal(renamed.status, 200, JSON.stringify(renamed.json))
        assert.equal(renamed.json.name, 'Public builds')
      } finally {
        await host.close()
      }
      assert.equal(
        (await api(node, 'PUT', '/api/v2/nodes/nope', admin, {})).status,
        404,
      )
      assert.equal(
        (
          await api(
            node,
            'DELETE',
            `/api/v2/nodes/${encodeURIComponent(added.json.fingerprint)}`,
            developer,
          )
        ).status,
        403,
      )
      assert.equal(
        (
          await api(
            node,
            'DELETE',
            `/api/v2/nodes/${encodeURIComponent(added.json.fingerprint)}`,
            admin,
          )
        ).status,
        200,
      )
      assert.equal(
        (await api(node, 'DELETE', '/api/v2/nodes/nope', admin)).status,
        404,
      )
    } finally {
      await node.close()
      await worker.close()
    }
  })

  it('reads no configuration file: nodes keep state only in their data directory', () => {
    // The legacy configuration loaders are used only by the legacy commands.
    const roots = ['master', 'node', 'link', 'setup'].map(
      (dir) => new URL(`../../src/${dir}/`, import.meta.url).pathname,
    )
    const files = roots.flatMap((dir) =>
      readdirSync(dir)
        .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
        .map((name) => path.join(dir, name)),
    )
    assert(files.length > 15)
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      assert(!/loadConfig|readPrivateJson|loadBuilderConfig/.test(source), file)
    }
    // Everything read from a data directory is a file the node wrote itself.
    const reads = files.flatMap((file) =>
      [
        ...readFileSync(file, 'utf8').matchAll(
          /(?:readPrivate|readFileSync)\(\s*(?:path\.join\([^,]+,\s*|this\.file\(|file\()?'([^']+)'/g,
        ),
      ].map((match) => match[1]!),
    )
    const allowed = new Set([
      'identity.key',
      'identity.pub',
      'tls.crt',
      'tls.key',
      'pairing.json',
      'node.json',
      'master.json',
      'assigned.json',
      'lock.pid',
      'setup-code',
    ])
    for (const name of reads) assert(allowed.has(name), name)
  })

  it('runs the test-storage reaper at start and stops it with the master; a Space whose teardown failed ten times is in its notices, and a failed pass leaves it serving', async () => {
    const spaces = new FakeSpaces()
    await spaces.start()
    const cloud = new FakeCloud(root)
    cloud.spaces = spaces
    const logs: string[] = []
    const options = {
      masterOptions: {
        cloudHosts: {
          provider: (): FakeCloud => cloud,
          publicAddress: async (): Promise<string> => '203.0.113.7',
          tickMs: 3_600_000,
          settleMs: 50,
        },
        spaces: {
          endpoint: (): string => spaces.endpoint,
          fetch: spaces.fetch as typeof fetch,
          wait: async (): Promise<void> => undefined,
          regions: ['sfo3'],
        },
        log: (line: string): number => logs.push(line),
      },
    }
    try {
      let node = await master('reaper', options)
      let running = node.master!
      await running.settings.set(localOperator, 'cloudAccounts', {
        accounts: [
          {
            id: 'do',
            name: 'DigitalOcean',
            provider: 'digitalocean',
            key: 'dop_v1_' + 'd'.repeat(64),
          },
        ],
      })
      const id = Number(
        running.database.db
          .prepare(
            "INSERT INTO accounts(name,role,created_at) VALUES('Mona','manager',0)",
          )
          .run().lastInsertRowid,
      )
      const mona = {
        role: 'manager' as const,
        accountId: id,
        label: `account:${id}`,
      }
      await running.testStorage.create(mona, {
        region: 'sfo3',
        name: 'reaped-at-start',
      })
      await running.testStorage.create(mona, { region: 'sfo3', name: 'stuck' })
      const db = (): DatabaseSync => node.databases.get('master.sqlite')!
      const state = (name: string): string =>
        String(
          db().prepare('SELECT state FROM test_storage WHERE name=?').get(name)!
            .state,
        )
      db()
        .prepare(
          "UPDATE test_storage SET expires_at=0 WHERE name='reaped-at-start'",
        )
        .run()
      await node.close()
      // The timer goes with the master.
      assert.equal(
        (running.testStorage as unknown as { timer?: unknown }).timer,
        undefined,
      )
      node = await master('reaper', options)
      running = node.master!
      for (let tries = 0; state('reaped-at-start') !== 'deleted'; tries++) {
        assert(tries < 500, 'the pass at start')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert(!spaces.buckets.has('reaped-at-start'))
      // Nine failures: no notice; the tenth names the Space.
      db()
        .prepare(
          "UPDATE test_storage SET state='deleting',delete_reason='deleted',attempts=9,next_attempt_at=NULL WHERE name='stuck'",
        )
        .run()
      assert(!running.notices().some((line) => line.includes('stuck')))
      spaces.failNext.set('DeleteBucket', 1)
      await running.testStorage.pass()
      assert.deepEqual(
        running.notices().filter((line) => line.includes('stuck')),
        [
          `Test Space stuck could not be deleted: ${String(db().prepare("SELECT error FROM test_storage WHERE name='stuck'").get()!.error)}`,
        ],
      )
      // A pass that fails logs one line; the master keeps serving, and the
      // next pass succeeds and clears the notice.
      db().exec('ALTER TABLE test_storage RENAME TO test_storage_away')
      logs.length = 0
      await running.testStorage.pass()
      db().exec('ALTER TABLE test_storage_away RENAME TO test_storage')
      assert.deepEqual(
        logs.filter((line) => line.startsWith('Test storage')),
        ['Test storage pass failed: no such table: test_storage'],
      )
      assert.equal((await api(node, 'GET', '/api/v2/node')).status, 200)
      db()
        .prepare("UPDATE test_storage SET next_attempt_at=0 WHERE name='stuck'")
        .run()
      await running.testStorage.pass()
      assert.equal(state('stuck'), 'deleted')
      assert(!running.notices().some((line) => line.includes('stuck')))
      // With a cloud account and no pool, the pools' pass still works out
      // the spend, so a spent budget refuses a create.
      await running.settings.set(localOperator, 'cloud', { monthlyBudget: 0 })
      await running.pools.tick()
      await assert.rejects(
        running.testStorage.create(mona, {
          region: 'sfo3',
          name: 'over-budget',
        }),
        {
          message:
            'The monthly cloud budget of $0 is spent. An administrator can raise it in Settings, under Cloud budget',
        },
      )
      assert.equal(
        db()
          .prepare(
            "SELECT COUNT(*) n FROM test_storage WHERE name='over-budget'",
          )
          .get()!.n,
        0,
      )
      await running.settings.set(localOperator, 'cloud', {
        monthlyBudget: 200,
      })
      await running.pools.tick()
      await running.testStorage.create(mona, {
        region: 'sfo3',
        name: 'over-budget',
      })
      await node.close()
    } finally {
      await spaces.close()
    }
  })
})

describe('U13.21 every settings write path backs up, and nothing else does', function () {
  this.timeout(300_000)
  /** The master's backup timers, fired by hand on the fake clock. */
  interface Timer {
    fn: () => void
    ms: number
    cleared: boolean
    fired: boolean
  }
  const timers: Timer[] = []
  let clock = Date.now()
  const backupTimers = {
    set: (fn: () => void, ms: number): Timer => {
      const timer = { fn, ms, cleared: false, fired: false }
      timers.push(timer)
      return timer
    },
    clear: (handle: unknown): void => {
      ;(handle as Timer).cleared = true
    },
  }
  const live = (): Timer[] =>
    timers.filter((timer) => !timer.cleared && !timer.fired)
  let dir: string
  let bare: string
  let c: Cluster
  let cloud: FakeCloud
  const spaces = new FakeSpaces()
  before(async () => {
    process.umask(0o077)
    dir = mkdtempSync(path.join(process.env.MASON_TEST_ROOT!, 'touch-'))
    bare = path.join(dir, 'backup.git')
    execFileSync('git', ['init', '-q', '--bare', bare])
    await spaces.start()
    cloud = new FakeCloud(dir)
    cloud.spaces = spaces
    c = await cluster(path.join(dir, 'cluster'), {
      coWorker: true,
      masterOptions: {
        now: () => clock,
        backupTimers,
        cloudHosts: {
          provider: () => cloud,
          publicAddress: async () => '203.0.113.7',
          tickMs: 3_600_000,
          settleMs: 50,
        },
        spaces: {
          endpoint: () => spaces.endpoint,
          fetch: spaces.fetch as typeof fetch,
          wait: async () => undefined,
          regions: ['sfo3'],
        },
      },
    })
    const master = c.master.master!
    await master.settings.set(localOperator, 'cloudAccounts', {
      accounts: [
        {
          id: 'do',
          name: 'DigitalOcean',
          provider: 'digitalocean',
          key: 'dop_v1_' + 'd'.repeat(64),
        },
      ],
    })
    await master.settings.set(localOperator, 'backup', {
      repository: bare,
      branch: 'backups',
    })
    // Edits back up once a backup has succeeded with the new deploy key.
    await master.backups.backup()
    await settle()
  })
  after(async () => {
    await c?.close()
    await cloud?.close()
    await spaces.close()
  })

  /** Runs every scheduled backup, then lets two quiet hours pass: the next edit backs up at once. */
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 5 && live().length > 0; round++)
      for (const timer of live()) {
        timer.fired = true
        timer.fn()
        await c.master.master!.backups.backup()
      }
    clock += 2 * 3_600_000
  }
  /** `edit` schedules a backup, at once since the last one is old. */
  const touches = async (
    label: string,
    edit: () => Promise<unknown> | unknown,
  ): Promise<void> => {
    await settle()
    const before = timers.length
    await edit()
    assert(timers.length > before, `${label} schedules a backup`)
    assert.equal(timers[before]!.ms, 0, `${label} backs up at once`)
  }
  const untouched = async (
    label: string,
    edit: () => Promise<unknown> | unknown,
  ): Promise<void> => {
    await settle()
    const before = timers.length
    await edit()
    // Anything the action does after it answers has time to land.
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(timers.length, before, `${label} schedules nothing`)
  }
  const MASONFILE = `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('wait', { on: { labels: ['nowhere'] }, run: wait })
}
export async function wait(ctx: Stage) {
  return { node: ctx.node.name }
}
`

  it('U13.21 a project saved with its apps and rules backs up; a run requested or cancelled, a discovery run, a sign-in, apple.code and a co-worker connect do not', async () => {
    const master = (): Master => c.master.master!
    const repo = c.repo('fixtures/touch')
    repo.commit({ 'Masonfile.ts': MASONFILE })
    await touches('a project saved', () =>
      master().saveProject(localOperator, 'touch', {
        repository: repo.url,
        apps: [{ bundleId: 'test.touch', name: 'Touch', platforms: ['ios'] }],
        rules: [{ pattern: '*', mode: 'request' }],
      }),
    )
    let run = ''
    await untouched('a run requested', async () => {
      const created = await c.api('POST', '/api/v2/runs', {
        project: 'touch',
        branch: 'master',
      })
      assert.equal(created.status, 202, created.text)
      run = String(created.json.id)
    })
    await untouched('a run cancelled', async () => {
      const cancelled = await c.api('POST', `/api/v2/runs/${run}/cancel`, {})
      assert.equal(cancelled.status, 200, cancelled.text)
      assert.equal(cancelled.json.cancelled, true)
    })
    await untouched('a discovery run', async () => {
      const discover = await c.api(
        'POST',
        '/api/v2/projects/touch/discover',
        {},
      )
      assert.equal(discover.status, 202, JSON.stringify(discover.json))
    })
    const paul = master()
      .people.list(localOperator)
      .find((person) => person.username === 'paul')!
    await untouched('a sign-in', () =>
      master().auth.start(paul.id, '127.0.0.1'),
    )
    await untouched('apple.code', () =>
      master().database.audit(
        localOperator,
        'apple.code',
        'someone@example.test',
      ),
    )
    // The co-worker attaches as the master starts: a connect, not a pairing.
    await untouched('a co-worker connect', async () => {
      await c.restartMaster()
      await c.until(
        () =>
          master()
            .registry.list()
            .some((node) => node.host === 'in-process' && node.connected) ||
          undefined,
        20_000,
        'the co-worker',
      )
    })
  })

  it('U13.21 settings areas, cloud accounts, people, groups, API keys and build-number seeds back up', async () => {
    const master = (): Master => c.master.master!
    await touches('settings.set', () =>
      master().settings.set(localOperator, 'master', {
        origin: 'https://master.touch.test',
      }),
    )
    await touches('clearSetting', () =>
      clearSetting(master().settings, localOperator, 'master'),
    )
    await touches('the logShipping area set', () =>
      master().settings.set(localOperator, 'logShipping', {
        url: 'https://opensearch.touch.test:9200',
        username: 'mason',
        retentionDays: 60,
      }),
    )
    const accounts = (extra: unknown[]): unknown => ({
      accounts: [
        {
          id: 'do',
          name: 'DigitalOcean',
          provider: 'digitalocean',
          key: { keep: true },
        },
        ...extra,
      ],
    })
    await touches('a cloud account added', () =>
      master().settings.set(
        localOperator,
        'cloudAccounts',
        accounts([
          {
            id: 'spare',
            name: 'Spare',
            provider: 'digitalocean',
            key: 'dop_v1_' + 'e'.repeat(64),
          },
        ]),
      ),
    )
    await touches('its key replaced', () =>
      master().settings.set(
        localOperator,
        'cloudAccounts',
        accounts([
          {
            id: 'spare',
            name: 'Spare',
            provider: 'digitalocean',
            key: 'dop_v1_' + 'f'.repeat(64),
          },
        ]),
      ),
    )
    await touches('a cloud account removed', () =>
      master().settings.set(localOperator, 'cloudAccounts', accounts([])),
    )
    let person = 0
    await touches('a person added', async () => {
      person = (
        await master().people.create(localOperator, {
          name: 'Tara Touch',
          emails: ['tara@example.test'],
        })
      ).id
    })
    await touches('a person updated', () =>
      master().people.update(localOperator, person, { name: 'Tara Touched' }),
    )
    await touches('a person invited', () =>
      master().people.invite(localOperator, person),
    )
    let group = 0
    await touches('a group created', () => {
      group = master().people.createGroup(localOperator, {
        name: 'Touch group',
      }).id
    })
    await touches('its membership changed', () =>
      master().people.updateGroup(localOperator, group, { members: [person] }),
    )
    await touches('a person removed', () =>
      master().people.remove(localOperator, person),
    )
    let key = ''
    await touches('an API key created', () => {
      key = master().keys.create(localOperator, {
        role: 'developer',
        name: 'touch',
      }).id
    })
    await touches('an API key revoked', () =>
      master().keys.revoke(localOperator, key),
    )
    const project = master().projects.get('touch') as { id: number }
    master()
      .database.db.prepare(
        'INSERT INTO build_number_schemes(project_id,key,scheme) VALUES(?,\'ios\',\'{"format":"N"}\')',
      )
      .run(project.id)
    await touches('a build-number seed', () =>
      master().seed('touch', 'ios', { last: '7' }, localOperator),
    )
    // A listener that throws never fails the edit.
    const errors: unknown[] = []
    const consoleError = console.error
    console.error = (...args: unknown[]): void => {
      errors.push(args.join(' '))
    }
    const broken = (): void => {
      throw new Error('broken listener')
    }
    master().database.edits.add(broken)
    try {
      await touches('an edit beside a broken listener', () =>
        master().keys.create(localOperator, {
          role: 'developer',
          name: 'kept',
        }),
      )
    } finally {
      master().database.edits.delete(broken)
      console.error = consoleError
    }
    assert(
      master()
        .keys.list()
        .some((made) => made.name === 'kept'),
    )
    assert.match(String(errors[0]), /broken listener/)
  })

  it('U13.21 a node paired, assigned and removed backs up', async () => {
    const master = (): Master => c.master.master!
    const worker = await startNode(
      {
        role: 'worker',
        data: path.join(dir, 'paired'),
        port: 0,
        linkPort: 0,
        listen: '127.0.0.1',
        heartbeatMs: 0,
        workerOptions: { systemRun: quietMac() },
      },
      quiet,
    )
    try {
      let fingerprint = ''
      await touches('a node paired', async () => {
        fingerprint = (
          await master().registry.add(
            `127.0.0.1:${worker.link!.port}`,
            worker.pairing!.key()!,
          )
        ).fingerprint
      })
      await touches('a node assigned', () =>
        master().registry.assign(fingerprint, {
          labels: ['touched'],
          slots: 2,
        }),
      )
      await touches('a node removed', () =>
        master().registry.remove(fingerprint),
      )
    } finally {
      await worker.close()
    }
  })

  it('U13.21 Spaces, a storage location removed, a host’s new Space, and cloud hosts and nodes made and removed back up', async () => {
    const master = (): Master => c.master.master!
    // A Space and a key made by hand, as a person would in DigitalOcean.
    spaces.buckets.set('mason-touch', new Map())
    const hand = await cloud.createSpacesKey('hand-touch', [
      { bucket: 'mason-touch', permission: 'readwrite' },
    ])
    await touches('a Space added', async () => {
      const saved = await c.api('POST', '/api/v2/storage/space', {
        url: 'https://mason-touch.sfo3.digitaloceanspaces.com',
        accessKeyId: hand.id,
        secretAccessKey: hand.secret,
      })
      assert.equal(saved.status, 200, saved.text)
    })
    await touches('a Space made with use: false', async () => {
      const made = await c.api('POST', '/api/v2/storage/space/new', {
        account: 'do',
        bucket: 'mason-touch-spare',
        region: 'sfo3',
        use: false,
      })
      assert.equal(made.status, 200, made.text)
    })
    const spare = master()
      .storageLocations.list()
      .find((location) => location.bucket === 'mason-touch-spare')!
    await touches('a storage location removed', () =>
      master().storageLocations.remove(
        localOperator,
        spare.id,
        'mason-touch-spare',
        {
          hostKeys: async () => [],
          hostForget: async () => undefined,
          forgetFiles: () => undefined,
          provider: () => cloud,
          destroyBucket: async () => undefined,
          masterId: master().masterId,
        },
      ),
    )
    await touches('a cloud host created', async () => {
      const made = await c.api('POST', '/api/v2/cloud/hosts', {
        name: 'touch',
        account: 'do',
        region: 'sfo3',
        size: 's-1vcpu-1gb',
      })
      assert.equal(made.status, 201, made.text)
    })
    await c.until(
      () => master().cloudHosts.get('touch')?.state === 'ready' || undefined,
      60_000,
      'the host',
    )
    // A manager's new Space is stored and left for the host's next check:
    // only setSpace's own edit can have scheduled the backup.
    const manager = master().keys.create(localOperator, {
      role: 'manager',
      name: 'touch manager',
    }).token
    await touches('a host given a new Space', async () => {
      const stored = await c.api(
        'POST',
        '/api/v2/cloud/hosts/touch/space',
        { bucket: 'later-touch', region: 'sfo3' },
        manager,
      )
      assert.equal(stored.status, 200, stored.text)
      assert.equal(master().cloudHosts.get('touch')!.space_pending, 1)
      assert(!spaces.buckets.has('later-touch'), 'no reconcile ran')
    })
    await touches('a cloud node created', async () => {
      const made = await c.api('POST', '/api/v2/cloud/nodes', {
        name: 'touch-node',
        account: 'do',
        region: 'sfo3',
        size: 's-1vcpu-1gb',
        type: 'linux-x86',
        labels: 'touch',
      })
      assert.equal(made.status, 201, made.text)
    })
    await c.until(
      () =>
        master().cloudHosts.get('touch-node', 'worker')?.state === 'ready' ||
        undefined,
      60_000,
      'the node',
    )
    await touches('a cloud node removed', async () => {
      const removed = await c.api('DELETE', '/api/v2/cloud/nodes/touch-node', {
        confirm: 'touch-node',
      })
      assert.equal(removed.status, 200, removed.text)
    })
    await touches('a cloud host removed', async () => {
      const removed = await c.api('DELETE', '/api/v2/cloud/hosts/touch', {
        confirm: 'touch',
      })
      assert.equal(removed.status, 200, removed.text)
    })
  })

  it('U13.21 an Apple certificate imported and removed, and the backup key confirmed, back up; a code resent does not', async () => {
    const master = (): Master => c.master.master!
    const TEAM = 'ABCDE12345'
    const made = fakeSigningCertificate(
      `Apple Distribution: Fake Team (${TEAM})`,
      TEAM,
    )
    writeFileSync(
      path.join(dir, 'identity.pem'),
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
      { cwd: dir, stdio: 'ignore' },
    )
    let certificate = 0
    await touches('an Apple certificate imported', async () => {
      const imported = await c.api('POST', '/api/v2/apple/certificates', {
        team: TEAM,
        p12: readFileSync(path.join(dir, 'identity.p12')).toString('base64'),
        password: 'pw',
      })
      assert.equal(imported.status, 201, imported.text)
      certificate = imported.json.id
    })
    await touches('an Apple certificate removed', async () => {
      const removed = await c.api(
        'DELETE',
        `/api/v2/apple/certificates/${certificate}`,
      )
      assert.equal(removed.status, 200, removed.text)
    })
    // The cluster's own key belongs to paul, so it can confirm the backup key.
    await touches('the backup key confirmed', async () => {
      const confirmed = await c.api(
        'POST',
        '/api/v2/settings/backup/confirm',
        {},
      )
      assert.equal(confirmed.status, 200, confirmed.text)
      assert.deepEqual(confirmed.json, { keyConfirmed: true })
    })
    await untouched('apple.resend', () =>
      master().database.audit(
        localOperator,
        'apple.resend',
        'someone@example.test',
      ),
    )
  })

  it('U13.21 an import or the first admin on a stopped master leaves backup_due_at, a refused import none, and the next start backs up at once', async () => {
    const dueAt = (data: string): number | undefined => {
      const db = new DatabaseSync(path.join(data, 'master.sqlite'), {
        readOnly: true,
      })
      try {
        const row = db
          .prepare("SELECT value FROM meta WHERE key='backup_due_at'")
          .get() as { value: string } | undefined
        return row == null ? undefined : Number(row.value)
      } finally {
        db.close()
      }
    }
    const fixture = deploymentFixture(dir)
    const imported = path.join(dir, 'stopped-import')
    const before = Date.now()
    await withStoppedMaster(imported, (database) =>
      importDeployment(database, fixture),
    )
    const due = dueAt(imported)!
    assert(due >= before && due <= Date.now(), String(due))
    // A second edit keeps the earlier due time.
    await withStoppedMaster(imported, (database) =>
      database.audit(localOperator, 'settings.set', 'x'),
    )
    assert.equal(dueAt(imported), due)
    // A later due time stored before the stop (a retry 30 minutes out) gives
    // way to the edit's: it backs up as the master next starts.
    const stored = new DatabaseSync(path.join(imported, 'master.sqlite'))
    stored
      .prepare("UPDATE meta SET value=? WHERE key='backup_due_at'")
      .run(String(Date.now() + 30 * 60_000))
    stored.close()
    const edited = Date.now()
    await withStoppedMaster(imported, (database) =>
      database.audit(localOperator, 'settings.set', 'x'),
    )
    const replaced = dueAt(imported)!
    assert(replaced >= edited && replaced <= Date.now(), String(replaced))
    // A refused import leaves nothing.
    const builder = path.join(dir, 'refused-builder.sqlite')
    writeFileSync(builder, readFileSync(fixture.builder))
    const changed = new DatabaseSync(builder)
    changed.exec('UPDATE builder_meta SET version=2')
    changed.close()
    const refused = path.join(dir, 'stopped-refused')
    await assert.rejects(
      withStoppedMaster(refused, (database) =>
        importDeployment(database, { ...fixture, builder }),
      ),
      /Unknown builder/,
    )
    assert.equal(dueAt(refused), undefined)
    // The offline first admin.
    const admin = path.join(dir, 'stopped-admin')
    await withStoppedMaster(admin, async (database) => {
      await createFirstAdmin(
        database,
        new MasterKeys(database),
        await setupRequest('ops'),
      )
      // Backups configured as the settings API saves them.
      const settings = new Settings(database)
      settings.register('backup', backupArea)
      await settings.set(localOperator, 'backup', {
        repository: bare,
        branch: 'stopped-admin',
      })
    })
    assert.notEqual(dueAt(admin), undefined)
    // The master started on it backs up at once.
    const count = timers.length
    const node = await startNode(
      {
        role: 'master',
        data: admin,
        port: 0,
        listen: '127.0.0.1',
        heartbeatMs: 0,
        masterOptions: { backupTimers },
      },
      quiet,
    )
    try {
      assert.equal(timers.length, count + 1)
      assert.equal(timers[count]!.ms, 0)
      const timer = timers[count]!
      timer.fired = true
      timer.fn()
      const status = await node.master!.backups.backup()
      assert.equal(status.backedUp, true, JSON.stringify(status))
      assert.equal(status.lastSuccess!.kind, 'orphan')
      assert.equal(dueAt(admin), undefined)
    } finally {
      await node.close()
    }
  })

  it('U13.21 migration 37 from a schema-35 database keeps its backup runs', () => {
    const db = new DatabaseSync(path.join(dir, 'schema-35.sqlite'))
    migrateMaster(db)
    db.exec(`
      DROP TABLE backup_runs;
      CREATE TABLE backup_runs (
        id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER,
        status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed')),
        kind TEXT NOT NULL DEFAULT 'commit' CHECK(kind IN ('commit','orphan')),
        commit_sha TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 1, auth TEXT
      ) STRICT;
      INSERT INTO backup_runs VALUES(3,1,2,'succeeded','orphan','abc',NULL,1,'github');
      INSERT INTO backup_runs VALUES(4,5,6,'failed','commit',NULL,'gone',3,NULL);
      UPDATE meta SET value='35' WHERE key='master_schema';`)
    migrateMaster(db)
    assert.deepEqual(
      db
        .prepare(
          'SELECT id,status,commit_sha,error,auth,content_digest FROM backup_runs ORDER BY id',
        )
        .all()
        .map((row) => ({ ...row })),
      [
        {
          id: 3,
          status: 'succeeded',
          commit_sha: 'abc',
          error: null,
          auth: 'github',
          content_digest: null,
        },
        {
          id: 4,
          status: 'failed',
          commit_sha: null,
          error: 'gone',
          auth: null,
          content_digest: null,
        },
      ],
    )
    db.prepare(
      "INSERT INTO backup_runs(started_at,status) VALUES(7,'unchanged')",
    ).run()
    db.close()
  })
})

describe('Snapshots of test machines across a master stop and start', function () {
  this.timeout(120_000)

  it('stops with a snapshot action open and a sync that never ends, then resumes the one and fails the other; a recovery failure is logged and the start goes on', async () => {
    const top = mkdtempSync(
      path.join(process.env.MASON_TEST_ROOT!, 'snapshot-restart-'),
    )
    const cloud = new FakeCloud(top)
    const provider = new FakeMachines()
    const logs: string[] = []
    const c = await cluster(path.join(top, 'cluster'), {
      masterOptions: {
        testMachines: { fixture: provider },
        cloud: { provider: () => cloud },
        log: (line: string): void => {
          logs.push(line)
        },
      },
    })
    try {
      const master = (): Master => c.master.master!
      await master().settings.set(localOperator, 'cloudAccounts', {
        accounts: [
          {
            id: 'do-test',
            name: 'do-test',
            provider: 'digitalocean',
            key: 'dop_v1_' + 'a'.repeat(64),
          },
        ],
      })
      const lease = master().keys.create(localOperator, {
        name: 'lease',
        role: 'manager',
        permissions: ['testMachines.lease'],
      }).token
      const until = async (
        check: () => boolean,
        what: string,
      ): Promise<void> => {
        const end = Date.now() + 20_000
        while (!check()) {
          if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      }
      const ready = async (): Promise<string> => {
        const made = await c.api(
          'POST',
          '/api/v2/test-machines',
          { platform: { os: 'ubuntu' }, ttlMinutes: 60, purpose: 'restart' },
          lease,
        )
        const id = made.json.id as string
        await until(
          () => master().testMachines.row(id)?.state === 'ready',
          `${id} ready`,
        )
        master()
          .database.db.prepare(
            'UPDATE test_machines SET provider=\'digitalocean\', account=\'do-test\', capabilities=\'{"publicIp":true,"addressPair":true,"snapshot":true}\' WHERE id=?',
          )
          .run(id)
        cloud.addDroplet(id)
        return id
      }
      const held = await ready()
      const syncing = await ready()
      cloud.holdActions.add('snapshot')
      provider.machines.get(syncing)!.overrides.set('sync', 'deaf')
      const open = await c.api(
        'POST',
        `/api/v2/test-machines/${held}/snapshots`,
        {},
        lease,
      )
      const hung = await c.api(
        'POST',
        `/api/v2/test-machines/${syncing}/snapshots`,
        {},
        lease,
      )
      assert.equal(open.status, 202, open.text)
      assert.equal(hung.status, 202, hung.text)
      const row = (id: string): Json =>
        master()
          .database.db.prepare('SELECT * FROM test_snapshots WHERE id=?')
          .get(id)
      await until(() => row(open.json.id).action_id != null, 'the action id')
      await until(
        () => provider.machines.get(syncing)!.commands.includes('sync'),
        'the sync',
      )
      const actionId = row(open.json.id).action_id as string
      // A graceful stop: neither the open action nor the sync holds it up.
      const started = Date.now()
      cloud.dropletActions = async (): Promise<never> =>
        await Promise.reject(new Error('the action list is down'))
      await c.restartMaster()
      assert(Date.now() - started < 15_000, 'the stop waited')
      // The restarted master answers while its recovery is under way.
      assert.equal(
        (await c.api('GET', '/api/v2/snapshots', undefined, lease)).status,
        200,
      )
      await until(
        () =>
          logs.includes(
            `Resuming snapshot ${open.json.id} (action ${actionId})`,
          ),
        'the resume line',
      )
      // The refused action list fails the row that never sent its action, with a log line.
      const unresumable = `Snapshot ${hung.json.id} cannot be resumed: the action list is down`
      await until(
        () => logs.includes(unresumable),
        'the logged recovery failure',
      )
      assert.equal(row(hung.json.id).state, 'failed')
      assert.equal(row(hung.json.id).reason, unresumable)
      cloud.release(actionId)
      await until(() => row(open.json.id).state === 'available', 'available')
      assert.equal(row(open.json.id).reason, null)
    } finally {
      await c.close()
      for (const machine of provider.machines.values()) await machine.close()
    }
  })
})

describe('The master’s NoMac SSH key', function () {
  const keyRow = (database: MasterDatabase): string =>
    (
      database.db
        .prepare("SELECT value FROM meta WHERE key='nomac_ssh_key'")
        .get() as { value: string }
    ).value
  const parses = (key: { privateKey: string; publicKey: string }): boolean =>
    !(ssh2.utils.parseKey(key.privateKey) instanceof Error) &&
    !(ssh2.utils.parseKey(key.publicKey) instanceof Error)
  const unparsable = {
    private:
      '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n',
    public: 'ssh-ed25519 AAAA mason-master',
  }
  const real = ssh2.utils.generateKeyPairSync
  afterEach(() => {
    ssh2.utils.generateKeyPairSync = real
  })

  it('U1.2 never stores an unparsable key, keeps a parsable one, and replaces a stored unparsable one', () => {
    const top = mkdtempSync(
      path.join(process.env.MASON_TEST_ROOT!, 'nomac-key-'),
    )
    const database = new MasterDatabase(
      new DatabaseSync(path.join(top, 'master.sqlite')),
    )
    const logs: string[] = []
    let calls = 0
    ssh2.utils.generateKeyPairSync = ((
      ...args: Parameters<typeof real>
    ): ReturnType<typeof real> => {
      calls++
      if (calls === 1) return unparsable as ReturnType<typeof real>
      // About one real key in 200 is unparsable too, and would add a call.
      for (;;) {
        const pair = real(...args)
        if (parses({ privateKey: pair.private, publicKey: pair.public }))
          return pair
      }
    }) as typeof real
    const made = nomacKey(database, (line) => logs.push(line))
    assert.equal(calls, 2)
    assert.ok(parses(made))
    assert.deepEqual(JSON.parse(keyRow(database)), made)
    assert.equal(logs.length, 0)

    // A stored parsable key is read back unchanged, with no keygen call.
    assert.deepEqual(
      nomacKey(database, (line) => logs.push(line)),
      made,
    )
    assert.equal(calls, 2)

    // A stored unparsable key, as a master before PI could have kept, is
    // replaced in the row by a fresh parsable one, once.
    const old = {
      privateKey: unparsable.private,
      publicKey: unparsable.public,
    }
    database.db
      .prepare("UPDATE meta SET value=? WHERE key='nomac_ssh_key'")
      .run(JSON.stringify(old))
    const replaced = nomacKey(database, (line) => logs.push(line))
    assert.ok(parses(replaced))
    assert.notDeepEqual(replaced, old)
    assert.notEqual(replaced.publicKey, made.publicKey)
    assert.deepEqual(JSON.parse(keyRow(database)), replaced)
    assert.ok(parses(JSON.parse(keyRow(database))))
    assert.deepEqual(logs, ['NoMac SSH key unreadable; replaced'])
    assert.deepEqual(
      nomacKey(database, (line) => logs.push(line)),
      replaced,
    )
    assert.equal(logs.length, 1)
    database.db.close()
  })
})

describe('Relay sessions in the master’s logs', function () {
  this.timeout(120_000)

  it('U2.2 U2.3 a session through the master’s relay is one ssh_sessions record, read by audit.read at /api/v2/logs/ssh-sessions, open while it runs', async () => {
    const top = mkdtempSync(
      path.join(process.env.MASON_TEST_ROOT!, 'relay-sessions-'),
    )
    const provider = new FakeMachines()
    const c = await cluster(path.join(top, 'cluster'), {
      masterOptions: { testMachines: { fixture: provider } },
    })
    const echo = createServer((socket) => socket.pipe(socket))
    echo.listen(0, '127.0.0.1')
    await once(echo, 'listening')
    const echoPort = (echo.address() as AddressInfo).port
    let client: ssh2.Client | undefined
    try {
      const master = (): Master => c.master.master!
      const made = master().keys.create(localOperator, {
        name: 'lease',
        role: 'manager',
        permissions: ['testMachines.lease'],
      })
      const reader = master().keys.create(localOperator, {
        name: 'reader',
        role: 'manager',
      }).token
      const developer = master().keys.create(localOperator, {
        name: 'developer',
        role: 'developer',
      }).token
      const created = await c.api(
        'POST',
        '/api/v2/test-machines',
        { platform: { os: 'ubuntu' }, ttlMinutes: 60, purpose: 'sessions' },
        made.token,
      )
      assert.equal(created.status, 201, created.text)
      const id = created.json.id as string
      await c.until(
        () => master().testMachines.row(id)?.state === 'ready',
        20_000,
        `${id} ready`,
      )
      const pair = sshKeyPair()
      const issued = await master().sshCa.issue({
        actor: master().keys.actor(master().keys.get(made.id)!),
        machine: id,
        publicKey: pair.public,
        hours: 1,
      })
      client = new ssh2.Client()
      const connected = client
      await new Promise<void>((resolve, reject) => {
        connected.once('ready', () => resolve())
        connected.once('error', reject)
        connected.connect({
          sock: master().relay.connect(id),
          username: id,
          authHandler: certAuth(id, certKey(pair.private, issued.certificate)),
          readyTimeout: 10_000,
        })
      })
      const poll = async (
        check: () => Promise<Json>,
        ms: number,
        label: string,
      ): Promise<Json> => {
        const end = Date.now() + ms
        for (;;) {
          const found = await check()
          if (found !== false) return found
          if (Date.now() > end)
            throw new Error(`Timed out waiting for ${label}`)
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
      }
      const sessions = async (
        query: string,
        key = reader,
      ): Promise<{ status: number; json: Json }> =>
        await c.api(
          'GET',
          `/api/v2/logs/ssh-sessions?machine=${id}${query}`,
          undefined,
          key,
        )
      // U2.3: the start row while the session runs.
      const open = await poll(
        async () => {
          const read = await sessions('&open=true')
          return read.json.records?.length === 1 ? read.json : false
        },
        20_000,
        'the open session',
      )
      assert.equal(open.records[0].end, undefined)
      assert.equal((await sessions('&open=true', developer)).status, 403)
      assert.equal((await sessions('', developer)).status, 403)
      assert.equal((await run(connected, 'echo hello')).stdout, 'hello\n')
      const channel = await new Promise<ssh2.ClientChannel>((resolve, reject) =>
        connected.forwardOut(
          '127.0.0.1',
          1234,
          '127.0.0.1',
          echoPort,
          (error, stream) => (error != null ? reject(error) : resolve(stream)),
        ),
      )
      channel.write('ping')
      const [data] = (await once(channel, 'data')) as [Buffer]
      assert.equal(data.toString(), 'ping')
      channel.end()
      await once(channel, 'close')
      connected.end()
      // U2.2: one row once the session ended, the start replaced by the end.
      const ended = await poll(
        async () => {
          const read = await sessions('')
          return read.json.records?.[0]?.end != null ? read.json : false
        },
        20_000,
        'the ended session',
      )
      assert.equal(ended.records.length, 1)
      const record = ended.records[0]
      assert.equal(record.id, open.records[0].id)
      assert(Date.parse(record.start) < Date.parse(record.end))
      assert(record.bytesIn > 0)
      assert(record.bytesOut > 0)
      assert.equal(record.forwards.length, 1)
      assert.equal(record.forwards[0].host, '127.0.0.1')
      assert.equal(record.forwards[0].port, echoPort)
      assert(record.forwards[0].bytes > 0)
      assert.equal(
        record.node,
        master().meshCa.row()?.masterName ?? master().identity.fingerprint,
      )
      assert.equal(record.transport, 'local')
      assert.equal(record.principal, `key:${made.id}`)
      assert.equal(
        master()
          .logs.local.db.prepare('SELECT count(*) AS n FROM ssh_sessions')
          .get()!.n,
        1,
      )
      // The audit row stays.
      assert.deepEqual(
        master()
          .database.db.prepare(
            "SELECT target,via FROM audit WHERE action='ssh.session'",
          )
          .all()
          .map((row) => ({ ...row })),
        [{ target: id, via: `in-process key:${made.id}` }],
      )
    } finally {
      client?.end()
      echo.close()
      await c.close()
      for (const machine of provider.machines.values()) await machine.close()
    }
  })
})

describe('The master’s own lines in its system log', function () {
  this.timeout(60_000)

  it('U2.8 a committed resource event’s line is in the master node’s system log, read as any of its lines', async () => {
    const top = mkdtempSync(
      path.join(process.env.MASON_TEST_ROOT!, 'resource-lines-'),
    )
    const c = await cluster(path.join(top, 'cluster'))
    // The cluster's nodes print through a quiet printer: the master's own
    // lines go through it too, never straight to the console.
    const printed: string[] = []
    const consoleLog = console.log
    console.log = (...args: unknown[]): void => {
      printed.push(args.map(String).join(' '))
    }
    try {
      const master = (): Master => c.master.master!
      master().database.audit(
        localOperator,
        'testStorage.create',
        'tm-lines-space',
      )
      // Not a resource event: no line.
      master().database.audit(localOperator, 'testMachine.create', 'tm-lines')
      const end = Date.now() + 10_000
      let texts: string[] = []
      while (texts.length === 0 && Date.now() < end) {
        await new Promise((resolve) => setTimeout(resolve, 20))
        texts = (
          await c.master.systemLogTail.lines({ q: 'tm-lines', limit: 10 })
        ).lines.map((line) => line.text)
      }
      assert.deepEqual(texts, [
        `testStorage.create tm-lines-space by ${localOperator.label}`,
      ])
      assert.deepEqual(
        printed.filter((line) => line.includes('tm-lines')),
        [],
      )
    } finally {
      console.log = consoleLog
      await c.close()
    }
  })
})

describe('M9 default type and labels of paired workers and the master’s own worker', function () {
  this.timeout(120_000)
  let top: string
  before(() => {
    top = mkdtempSync(path.join(process.env.MASON_TEST_ROOT!, 'defaults-'))
  })

  const worker = async (name: string): Promise<RunningNode> =>
    await startNode(
      {
        role: 'worker',
        data: path.join(top, name),
        port: 0,
        linkPort: 0,
        listen: '127.0.0.1',
        heartbeatMs: 0,
      },
      quiet,
    )

  it('pairs a worker left without a type or labels as on-prem with builder and setup, keeps sent fields, and pairs a host as before', async () => {
    const node = await startNode(
      {
        role: 'master',
        data: path.join(top, 'pairing'),
        port: 0,
        listen: '127.0.0.1',
        heartbeatMs: 0,
      },
      quiet,
    )
    const started: RunningNode[] = []
    try {
      const { token: admin } = await createFirstAdmin(
        node.master!.database,
        node.master!.keys,
        await setupRequest(),
      )
      const pair = async (
        paired: RunningNode,
        fields: Record<string, unknown> = {},
      ): Promise<Json> => {
        const answer = await api(node, 'POST', '/api/v2/nodes', admin, {
          address: `127.0.0.1:${paired.link!.port}`,
          key: paired.pairing!.key(),
          ...fields,
        })
        assert.equal(answer.status, 201, JSON.stringify(answer.json))
        return answer.json
      }
      const kinds: Array<[Record<string, unknown>, unknown]> = [
        [{}, ['on-prem', ['builder', 'setup']]],
        [{ type: 'linux' }, ['linux', ['builder', 'setup']]],
        [{ labels: ['docker'] }, ['on-prem', ['docker']]],
        // Sent empty is sent: kept as sent.
        [{ type: '', labels: [] }, ['', []]],
      ]
      for (const [index, [fields, expected]] of kinds.entries()) {
        const paired = await worker(`pair-w${index}`)
        started.push(paired)
        const answer = await pair(paired, fields)
        assert.equal(answer.role, 'worker')
        assert.deepEqual(
          [answer.type, answer.labels],
          expected,
          JSON.stringify(fields),
        )
      }
      // A host paired with its address and key alone is a host, given no
      // worker's fields.
      const host = await startNode(
        {
          role: 'host',
          data: path.join(top, 'pair-h'),
          port: 0,
          linkPort: 0,
          listen: '127.0.0.1',
          heartbeatMs: 0,
        },
        quiet,
      )
      started.push(host)
      const hosted = await pair(host)
      assert.equal(hosted.role, 'host')
      assert.equal(hosted.type, '')
      assert(!hosted.labels.includes('builder'), hosted.labels)
    } finally {
      for (const paired of started) await paired.close()
      await node.close()
    }
  })

  it('makes the master’s own worker’s row with the defaults it is given, and keeps a stored row’s type and labels', async () => {
    const node = await startNode(
      {
        role: 'master',
        data: path.join(top, 'local'),
        port: 0,
        listen: '127.0.0.1',
        heartbeatMs: 0,
      },
      quiet,
    )
    const links: Link[] = []
    try {
      const registry = node.master!.registry
      const attach = async (
        fingerprint: string,
        defaults?: LocalWorkerDefaults,
      ): Promise<NodeRecord> => {
        const [masterWire, workerWire] = memoryPair()
        links.push(
          new Link(workerWire, {
            localRole: 'worker',
            peerRole: 'master',
            dialer: false,
            methods: {
              requests: { 'node.configure': (params): unknown => params },
            },
            peer: { fingerprint, version: '0.0.0' },
          }),
        )
        await registry.attachLocal(masterWire, fingerprint, 'local', defaults)
        return registry.get(fingerprint)!
      }
      const read = (record: NodeRecord): unknown => [
        record.host,
        record.type,
        record.labels,
      ]
      const fresh = await attach('mldsa65:new-installation', NEW_MASTER_WORKER)
      assert.deepEqual(read(fresh), [
        'in-process',
        'on-prem',
        ['builder', 'setup'],
      ])
      const existing = await attach('mldsa65:existing-master')
      assert.deepEqual(read(existing), ['in-process', '', ['setup']])
      assert.deepEqual(
        read(await attach('mldsa65:existing-master-2', EXISTING_MASTER_WORKER)),
        ['in-process', '', ['setup']],
      )
      // A second attach, with either defaults, keeps what is stored.
      await registry.assign('mldsa65:existing-master', {
        type: 'mac',
        labels: ['signing'],
      })
      for (const defaults of [NEW_MASTER_WORKER, EXISTING_MASTER_WORKER]) {
        assert.deepEqual(
          read(await attach('mldsa65:existing-master', defaults)),
          ['in-process', 'mac', ['signing']],
        )
        assert.deepEqual(
          read(await attach('mldsa65:new-installation', defaults)),
          ['in-process', 'on-prem', ['builder', 'setup']],
        )
      }
    } finally {
      for (const link of links) link.close()
      await node.close()
    }
  })

  const BUILD_MASONFILE = `
import type { Setup, Stage } from '@mason/types'
export function setup(m: Setup) {
  m.apiVersion(1)
  m.stage('build', { on: { type: 'on-prem', labels: ['builder'] }, run: build })
}
export async function build(ctx: Stage) {
  return { node: ctx.node.name }
}
`
  const requestBuild = async (c: Cluster): Promise<string> => {
    const repo = c.repo('fixtures/builder')
    repo.commit({ 'Masonfile.ts': BUILD_MASONFILE })
    c.master.master!.saveProject(localOperator, 'builder', {
      repository: repo.url,
      rules: [{ pattern: '*', mode: 'request' }],
    })
    const created = await c.api('POST', '/api/v2/runs', {
      project: 'builder',
      branch: 'master',
    })
    assert.equal(created.status, 202, created.text)
    return String(created.json.id)
  }
  const stageOf = (c: Cluster, id: string): Json =>
    (c.master.master!.run(id) as Json).stages.find(
      (entry: Json) => entry.name === 'build',
    )

  it('places an on-prem builder stage on a new installation’s own worker', async () => {
    const c = await cluster(path.join(top, 'new-cluster'), {
      master: {
        defaultWorker: true,
        workerOptions: { systemRun: quietMac(), vmHost: null },
      },
    })
    try {
      const own = c.master
        .master!.registry.list()
        .find((node) => node.host === 'in-process')!
      assert.deepEqual(
        [own.type, own.labels],
        ['on-prem', ['builder', 'setup']],
      )
      const id = await requestBuild(c)
      const done = await c.until(
        () =>
          stageOf(c, id)?.status === 'succeeded' ? stageOf(c, id) : undefined,
        60_000,
        'the build stage',
      )
      assert.deepEqual(done.output, { node: own.name })
    } finally {
      await c.close()
    }
  })

  it('places it nowhere on an existing master’s --worker row until a builder connects', async () => {
    const c = await cluster(path.join(top, 'old-cluster'), { coWorker: true })
    try {
      const own = c.master
        .master!.registry.list()
        .find((node) => node.host === 'in-process')!
      assert.deepEqual([own.type, own.labels], ['', ['setup']])
      const id = await requestBuild(c)
      // Setup runs on the master's worker; the build stage waits.
      await c.until(
        () =>
          stageOf(c, id)?.status === 'queued' &&
          (c.master.master!.run(id) as Json).stages.find(
            (entry: Json) => entry.name === '@setup',
          )?.status === 'succeeded'
            ? true
            : undefined,
        60_000,
        'the build stage waiting',
      )
      await new Promise((resolve) => setTimeout(resolve, 500))
      assert.equal(stageOf(c, id).status, 'queued')
      await c.startWorker({
        name: 'builder',
        type: 'on-prem',
        labels: ['builder'],
      })
      const done = await c.until(
        () =>
          stageOf(c, id)?.status === 'succeeded' ? stageOf(c, id) : undefined,
        60_000,
        'the build stage on the builder',
      )
      assert.equal(done.output.node, 'builder')
    } finally {
      await c.close()
    }
  })
})
