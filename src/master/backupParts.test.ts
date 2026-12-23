import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import {
  assembleParts,
  BadBackup,
  BACKUP_LEAVES_OUT,
  contentDigest,
  decodeManifest,
  encodeManifest,
  integrityError,
  isBadBackup,
  PART_BYTES,
  runDigest,
  splitSnapshot,
  type BackupPart,
} from './backupParts.js'
import { MasterDatabase } from './database.js'
import { MASTER_SCHEMA } from './schema.js'

const KEY = randomBytes(32)

/** A scratch directory with databases in it. */
class Rig {
  readonly dir = mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'parts-'),
  )
  private files = 0
  file(): string {
    return path.join(this.dir, `${this.files++}.sqlite`)
  }
  /** A master's database with `sql` run on it. */
  master(sql = ''): DatabaseSync {
    const { db } = new MasterDatabase(new DatabaseSync(this.file()), () => 0)
    db.exec('PRAGMA foreign_keys=OFF')
    db.exec(sql)
    return db
  }
  /** A database of the test's own tables. */
  plain(sql: string): DatabaseSync {
    const db = new DatabaseSync(this.file())
    db.exec(sql)
    return db
  }
  /** `VACUUM INTO`, as a backup takes its snapshot, with `change` made to the copy. */
  snapshot(db: DatabaseSync, change = ''): string {
    const file = this.file()
    db.prepare('VACUUM INTO ?').run(file)
    const copy = new DatabaseSync(file, { enableForeignKeyConstraints: false })
    copy.exec(change)
    copy.close()
    return file
  }
  async split(
    db: DatabaseSync,
    change?: string,
    key = KEY,
  ): Promise<BackupPart[]> {
    const parts: BackupPart[] = []
    for await (const part of splitSnapshot(this.snapshot(db, change), key))
      parts.push(part)
    return parts
  }
  assemble(parts: Array<Pick<BackupPart, 'path' | 'plain'>>): DatabaseSync {
    const file = this.file()
    assembleParts(parts, file)
    return new DatabaseSync(file)
  }
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`
const tablesOf = (db: DatabaseSync): string[] =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((row) => String(row.name))
/** Every row of a table with its rowid and each value's type, in rowid order. */
const rowsOf = (db: DatabaseSync, table: string): unknown[] => {
  const columns = db
    .prepare(`PRAGMA table_info(${quoted(table)})`)
    .all()
    .map((column) => quoted(String(column.name)))
  const select = db.prepare(
    `SELECT rowid,${columns.map((name) => `${name},typeof(${name})`).join(',')} FROM ${quoted(table)} ORDER BY rowid`,
  )
  select.setReadBigInts(true)
  select.setReturnArrays(true)
  return select.all()
}
const schemaOf = (db: DatabaseSync): unknown => ({
  version: db.prepare('PRAGMA user_version').get(),
  objects: db
    .prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY name')
    .all(),
})
const digests = (parts: BackupPart[]): Map<string, string> =>
  new Map(parts.map((part) => [part.path, part.digest]))
/** The paths whose digests differ, or that only one side has. */
const changed = (before: BackupPart[], after: BackupPart[]): string[] => {
  const [a, b] = [digests(before), digests(after)]
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter((name) => a.get(name) !== b.get(name))
    .sort()
}
const of = (parts: BackupPart[], table: string): BackupPart[] =>
  parts.filter((part) => part.table === table)
/** The first and last rowid a range's file name gives. */
const rangeOf = (part: BackupPart): [bigint, bigint] => {
  const [, first, last] = /\/(-?\d+)-(-?\d+)\.enc$/.exec(part.path)!
  return [BigInt(first!), BigInt(last!)]
}
/** A `worker_inventory` row. */
const reported = (
  fingerprint: string,
  inventory: object,
  quarantine: string | null = null,
  updated = 1,
): string =>
  `INSERT INTO worker_inventory(fingerprint,inventory,quarantine,updated) VALUES('${fingerprint}','${JSON.stringify(inventory)}',${quarantine == null ? 'NULL' : `'${quarantine}'`},${updated}) ON CONFLICT(fingerprint) DO UPDATE SET inventory=excluded.inventory,quarantine=excluded.quarantine,updated=excluded.updated;`
const PROXMOX = {
  backend: 'proxmox',
  node: 'pve1',
  freeCores: 4,
  freeMemoryGb: 8,
  freeDiskGb: 100,
  vms: [
    { name: 'a', vmid: 101, cpus: 2, running: true, wanIps: ['203.0.113.5'] },
    { name: 'b', vmid: 102, cpus: 2, running: true },
  ],
  wan: {
    bridge: 'vmbr0',
    cidr: '203.0.113.2/24',
    gateway: '203.0.113.1',
    addresses: [{ ip: '203.0.113.5', mac: '02:00:00:00:00:01' }],
    refusal: null,
  },
}
const MAC = { backend: 'tart', tartVersion: null, freeDiskGb: 50, vms: [] }

describe('A snapshot as parts', function () {
  this.timeout(120_000)
  const rig = new Rig()

  it('U13.25a comes back with the same rows, rowids, schema and counters', async () => {
    const db = rig.master(`
      INSERT INTO accounts(id,name,username,password,role,created_at) VALUES(1,'Ann Ünï 🧱','ann','{}','admin',9007199254740993),(7,'','bob',NULL,'tester',-9223372036854775808);
      INSERT INTO cloud_snapshots(pool,provider_id,size_gb,version,created_at) VALUES('p','x',3.0,'1',1),('p','y',2.5,'1',1);
      INSERT INTO meta(key,value) VALUES('nul','a' || char(0) || 'b');
      INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,created_at) VALUES(1,'app','App','https://github.com/a/b.git','pipeline',60,0);
      INSERT INTO project_secrets(id,project_id,name,kind,contents,text,bytes,updated_at) VALUES(41,1,'A','value','x',1,1,0),(42,1,'B','value','x',1,1,0);
      DELETE FROM project_secrets WHERE id=42;
      INSERT INTO cloud_hosts(rowid,name,account,provider,region,size,image,state,created_at,updated_at) VALUES(5,'h1','a','do','r','s','i','removed',0,0),(-3,'h2','a','do','r','s','i','ready',0,0);
      CREATE TABLE odd(a INTEGER, b, "a ""b" TEXT);
      INSERT INTO odd VALUES(1,X'00FF',NULL),(2,X'',''),(3,1.0,'x'),(4,1e300,'y'),(5,'text','z');
      CREATE INDEX odd_b ON odd(b) WHERE a>1;
      CREATE VIEW odd_view AS SELECT a FROM odd;
      CREATE TRIGGER odd_insert AFTER INSERT ON odd BEGIN DELETE FROM odd; END;`)
    const parts = await rig.split(db)
    const back = rig.assemble(parts)
    assert.deepEqual(schemaOf(back), schemaOf(db))
    // A new master's log of changes is one of the tables left out.
    db.exec(
      "DELETE FROM change_log; DELETE FROM sqlite_sequence WHERE name='change_log'",
    )
    for (const table of tablesOf(db))
      assert.deepEqual(rowsOf(back, table), rowsOf(db, table), table)
    assert.deepEqual(
      back
        .prepare("SELECT seq FROM sqlite_sequence WHERE name='project_secrets'")
        .get()?.seq,
      42,
    )
    assert.equal(
      back.prepare('PRAGMA integrity_check').get()!.integrity_check,
      'ok',
    )
    // What comes back splits into the same parts.
    assert.deepEqual(changed(parts, await rig.split(back)), [])
  })

  it('U13.25b leaves out what a master makes again, and keeps quarantines and VM hosts', async () => {
    const db = rig.master(`
      INSERT INTO accounts(id,name,created_at) VALUES(1,'Ann',0);
      INSERT INTO backup_runs(started_at,status) VALUES(1,'running');
      INSERT INTO master_sessions(hash,account_id,permission_version,csrf,address,created_at,expires_at) VALUES('left-out-marker',1,0,'c','a',0,1);
      INSERT INTO sign_in_failures(key,failures,first_at) VALUES('left-out-marker',1,0);
      INSERT INTO change_log(entity,key,operation,at) VALUES('app','left-out-marker','put',1);
      INSERT INTO masonfiles(key,project_id,commit_sha,file,text,created_at) VALUES('k',1,'c','Masonfile.ts','left-out-marker',0);
      INSERT INTO meta(key,value) VALUES('backup_due_at','left-out-marker'),('backup_reminded_at','left-out-marker'),('backup_untried_key','left-out-marker'),('kept','1');
      INSERT INTO worker_inventory(fingerprint,inventory,quarantine,updated) VALUES('broken','left-out-marker',NULL,1),('garbled','not JSON','bad disk',1);
      ${reported('linux', { packages: ['left-out-marker'] })}
      ${reported('intel', { vmHost: null, packages: ['left-out-marker'] })}
      ${reported('quarantined', { packages: ['q'] }, 'bad disk')}
      ${reported('proxmox', { vmHost: PROXMOX, packages: ['p'] })}
      ${reported('mac', { vmHost: MAC, packages: ['m'] })}`)
    const parts = await rig.split(db)
    for (const part of parts)
      assert.ok(!part.plain.includes('left-out-marker'), part.path)
    const back = rig.assemble(parts)
    assert.deepEqual(tablesOf(back), tablesOf(db))
    for (const table of BACKUP_LEAVES_OUT.tables) {
      assert.deepEqual(of(parts, table), [], table)
      if (tablesOf(back).includes(table))
        assert.deepEqual(rowsOf(back, table), [], table)
    }
    assert.deepEqual(
      back
        .prepare('SELECT key FROM meta ORDER BY key')
        .all()
        .map((row) => row.key),
      ['kept', 'master_schema'],
    )
    assert.deepEqual(rowsOf(back, 'sqlite_sequence'), [])
    const inventories = (from: DatabaseSync): unknown[] =>
      from
        .prepare(
          "SELECT * FROM worker_inventory WHERE fingerprint IN ('garbled','mac','proxmox','quarantined') ORDER BY fingerprint",
        )
        .all()
    assert.equal(rowsOf(back, 'worker_inventory').length, 4)
    assert.deepEqual(inventories(back), inventories(db))
  })

  it('U13.25c changes only the parts that hold the rows that changed', async () => {
    const db = rig.master()
    const append = (count: number): void => {
      const insert = db.prepare(
        "INSERT INTO audit(action,target,at,via) VALUES('run.stage',?,1,?)",
      )
      db.exec('BEGIN')
      for (let i = 0; i < count; i++) insert.run(`t${i}`, 'v'.repeat(60))
      db.exec('COMMIT')
    }
    append(20_000)
    const before = await rig.split(db)
    const audit = of(before, 'audit')
    assert.ok(audit.length > 5, `${audit.length} parts`)
    for (const part of before)
      assert.ok(part.plain.length <= PART_BYTES + 200, part.path)
    // The ranges cover the rowids once, in order.
    for (let i = 1; i < audit.length; i++)
      assert.ok(rangeOf(audit[i - 1]!)[1] < rangeOf(audit[i]!)[0])
    const newest = audit.at(-1)!
    append(50)
    const grown = await rig.split(db)
    for (const file of changed(before, grown)) {
      const part = of([...grown, ...before], 'audit').find(
        ({ path: name }) => name === file,
      )
      assert.ok(part != null, file)
      assert.ok(rangeOf(part)[0] >= rangeOf(newest)[0], file)
    }
    assert.ok(changed(before, grown).length > 0)
    db.exec("UPDATE audit SET target='edited' WHERE id=5000")
    const updated = await rig.split(db)
    const holds = (part: BackupPart, id: bigint): boolean =>
      rangeOf(part)[0] <= id && id <= rangeOf(part)[1]
    assert.deepEqual(
      changed(grown, updated),
      of(grown, 'audit')
        .filter((part) => holds(part, 5000n))
        .map((part) => part.path),
    )
    // The oldest rows go: only parts at or before the last one deleted change.
    db.exec('DELETE FROM audit WHERE id<=3000')
    const pruned = await rig.split(db)
    const touched = changed(updated, pruned)
    assert.ok(touched.length > 0)
    for (const file of touched) {
      const old = updated.find((part) => part.path === file)
      if (old != null) assert.ok(rangeOf(old)[0] <= 4096n, file)
    }
    assert.deepEqual(rowsOf(rig.assemble(pruned), 'audit'), rowsOf(db, 'audit'))
  })

  it('U13.25d puts each row in exactly one part, whatever its size and rowid', async () => {
    const db = rig.plain(
      'CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE one(id INTEGER PRIMARY KEY, v TEXT)',
    )
    const insert = db.prepare('INSERT INTO t VALUES(?,?)')
    const big = 'x'.repeat(2 * PART_BYTES)
    db.prepare('INSERT INTO one VALUES(9,?)').run(big)
    insert.run(1, 'small')
    assert.deepEqual(
      (await rig.split(db)).map((part) => part.path),
      ['schema.enc', 'tables/one.enc', 'tables/t.enc'],
    )
    // Past the limit, the table's one file becomes ranges.
    insert.run(2, big)
    insert.run(3, 'small')
    const ids = new Set([1n, 2n, 3n, 2n ** 63n - 1n, -(2n ** 63n), -1n, 0n])
    while (ids.size < 3000)
      ids.add(BigInt.asIntN(64, randomBytes(8).readBigUInt64BE()))
    db.exec('BEGIN')
    for (const id of ids)
      if (![1n, 2n, 3n].includes(id)) insert.run(id, 'y'.repeat(400))
    db.exec('COMMIT')
    const parts = of(await rig.split(db), 't')
    assert.ok(parts.length > 3)
    const found: bigint[] = []
    for (const part of parts) {
      const [first, last] = rangeOf(part)
      const held = [...ids].filter((id) => first <= id && id <= last)
      assert.ok(held.length > 0, part.path)
      assert.equal(
        part.plain.length > PART_BYTES + 200,
        held.includes(2n),
        part.path,
      )
      if (held.includes(2n)) assert.deepEqual(held, [2n])
      found.push(...held)
    }
    assert.equal(found.length, ids.size)
    assert.equal(new Set(found).size, ids.size)
    const back = rig.assemble(await rig.split(db))
    for (const table of ['t', 'one'])
      assert.deepEqual(rowsOf(back, table), rowsOf(db, table))
  })

  it('U13.25e splits two copies of one database alike, and refuses a table without rowids', async () => {
    const db = rig.master(`
      INSERT INTO meta(key,value) VALUES('b','1'),('a','2'),('c','3');
      DELETE FROM meta WHERE key='b';
      CREATE TABLE loose(a TEXT, b INTEGER);
      INSERT INTO loose VALUES('z',3),('x',1),('q',9),('y',2);
      DELETE FROM loose WHERE a='x';`)
    const first = await rig.split(db)
    assert.deepEqual(digests(await rig.split(db)), digests(first))
    assert.deepEqual(rowsOf(rig.assemble(first), 'loose'), rowsOf(db, 'loose'))
    const without = rig
      .master()
      .prepare(
        "SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND wr=1",
      )
      .all()
    assert.deepEqual(without, [])
    await assert.rejects(
      rig.split(
        rig.plain('CREATE TABLE keyed(k TEXT PRIMARY KEY) WITHOUT ROWID'),
      ),
      /The table keyed is WITHOUT ROWID/,
    )
    await assert.rejects(
      rig.split(rig.plain('CREATE TABLE "a/b"(k)')),
      /The table name a\/b cannot name a backup file/,
    )
    // SQLite makes its statistics again, and refuses a table of their name.
    const analyzed = await rig.split(
      rig.plain(
        'CREATE TABLE t(a); CREATE INDEX i ON t(a); INSERT INTO t VALUES(1); ANALYZE',
      ),
    )
    assert.deepEqual(
      analyzed.map((part) => part.path),
      ['schema.enc', 'tables/t.enc'],
    )
    assert.deepEqual(tablesOf(rig.assemble(analyzed)), ['t'])
  })

  it('U13.25f digests what a restore brings back, and nothing that only an idle master rewrites', async () => {
    const vmHost = (change: object = {}, updated = 1): string =>
      reported('pve', { vmHost: { ...PROXMOX, ...change } }, null, updated)
    const db = rig.master(`
      INSERT INTO accounts(id,name,username,password,role,created_at) VALUES(1,'Ann','ann','{}','admin',0);
      INSERT INTO projects(id,slug,name,repository,format,timeout_seconds,created_at) VALUES(1,'app','App','https://github.com/a/b.git','pipeline',60,0);
      INSERT INTO automatic_branches(project_id,branch,last_checked,observed_commit) VALUES(1,'master',1,'abc');
      INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,last_seen) VALUES('fp','pk','ch','worker','127.0.0.1',1,'w1',0,1);
      INSERT INTO test_storage(name,account,region,endpoint,key_id,owner,owner_label,state,created_at,expires_at,bytes,measured_at) VALUES('ts-space','do','sfo3','https://sfo3.digitaloceanspaces.com','DO00KEY','account:1','Ann','ready',0,1,10,1);
      INSERT INTO conditioners(name,host,port,cert_hash,root_key,version,interfaces,added_at,last_seen,last_error) VALUES('UDM 10.10.7.1','10.10.7.1',10443,'ch','rk','2.0.0','[]',0,1,'timed out');
      INSERT INTO project_secrets(project_id,name,kind,contents,text,bytes,updated_at) VALUES(1,'A','value','x',1,1,0);
      INSERT INTO change_log(entity,key,operation,at) VALUES('project','app','put',0);
      ${reported('fp', { freeDisk: 1 })}
      ${reported('mac', { vmHost: MAC })}
      ${vmHost()}`)
    const base = await rig.split(db)
    const moved = async (change: string): Promise<string[]> =>
      changed(base, await rig.split(db, change))
    assert.match(base[0]!.digest, /^[0-9a-f]{64}$/)
    const [a, b] = PROXMOX.vms
    const { wan } = PROXMOX
    const inventories = ['tables/worker_inventory.enc']
    for (const [what, change, paths] of [
      [
        'a configuration row',
        "UPDATE accounts SET name='Anne'",
        ['tables/accounts.enc'],
      ],
      [
        'a history row',
        "INSERT INTO audit(action,target,at,via) VALUES('x','y',1,'test')",
        ['tables/audit.enc'],
      ],
      [
        'a kept counter',
        "UPDATE sqlite_sequence SET seq=seq+1 WHERE name='project_secrets'",
        ['tables/sqlite_sequence.enc'],
      ],
      [
        'another meta row',
        "INSERT INTO meta(key,value) VALUES('other','1')",
        ['tables/meta.enc'],
      ],
      [
        'what a poll observed',
        "UPDATE automatic_branches SET observed_commit='def'",
        ['tables/automatic_branches.enc'],
      ],
      ["a node's name", "UPDATE nodes SET name='w2'", ['tables/nodes.enc']],
      [
        "a test Space's state",
        "UPDATE test_storage SET state='deleting'",
        ['tables/test_storage.enc'],
      ],
      [
        "a conditioner's name",
        "UPDATE conditioners SET name='VM gateway'",
        ['tables/conditioners.enc'],
      ],
      [
        'a conditioner removed',
        'UPDATE conditioners SET removed=1',
        ['tables/conditioners.enc'],
      ],
      [
        "a conditioner's root key, re-paired",
        "UPDATE conditioners SET root_key='rk2',cert_hash='ch2'",
        ['tables/conditioners.enc'],
      ],
      [
        'a table emptied',
        'DELETE FROM conditioners',
        ['tables/conditioners.enc'],
      ],
      [
        "a worker's quarantine",
        "UPDATE worker_inventory SET quarantine='x' WHERE fingerprint='fp'",
        inventories,
      ],
      ['a quarantined worker', reported('fp2', {}, 'x', 2), inventories],
      [
        'a VM made',
        vmHost({ vms: [a, b, { name: 'c', vmid: 103 }] }),
        inventories,
      ],
      ['a VM gone', vmHost({ vms: [a] }), inventories],
      [
        "a VM's address",
        vmHost({ vms: [{ ...a, wanIps: [] }, b] }),
        inventories,
      ],
      ["a VM's id", vmHost({ vms: [a, { ...b, vmid: 104 }] }), inventories],
      ...Object.keys(wan).map(
        (field) =>
          [
            `wan.${field}`,
            vmHost({ wan: { ...wan, [field]: 'other' } }),
            inventories,
          ] as const,
      ),
      ['no public addresses', vmHost({ wan: null }), inventories],
      [
        "a node's first report as a VM host",
        reported('new', { vmHost: MAC }),
        inventories,
      ],
      // Facts of another shape are only a change.
      ...[{}, 'x', [null], [{ name: 5 }], [{ name: 'a', vmid: 'x' }]].map(
        (vms) =>
          [
            `vms of another shape: ${JSON.stringify(vms)}`,
            vmHost({ vms }),
            inventories,
          ] as const,
      ),
      ...['x', 5, true, [], {}].map(
        (facts) =>
          [
            `facts of another shape: ${JSON.stringify(facts)}`,
            reported('pve', { vmHost: facts }),
            inventories,
          ] as const,
      ),
    ] as const)
      assert.deepEqual(await moved(change), paths, what)
    for (const [what, change] of [
      [
        'a backup run',
        "INSERT INTO backup_runs(started_at,status) VALUES(1,'running')",
      ],
      [
        "the backup's rows in meta",
        "INSERT INTO meta(key,value) VALUES('backup_reminded_at','5'),('backup_due_at','5'),('backup_untried_key','ssh-ed25519 x')",
      ],
      [
        'automatic_branches.last_checked',
        'UPDATE automatic_branches SET last_checked=2',
      ],
      ['nodes.last_seen', 'UPDATE nodes SET last_seen=2'],
      [
        "a conditioner's health poll",
        `UPDATE conditioners SET last_seen=2,version='2.0.1',interfaces='[{"name":"br5"}]',last_error='unreachable'`,
      ],
      [
        'test_storage.bytes and measured_at',
        'UPDATE test_storage SET bytes=4096,measured_at=2',
      ],
      ["a worker's report", reported('fp', { freeDisk: 4097 }, null, 2)],
      ["a newly paired worker's first report", reported('fp2', {})],
      [
        "a worker's report not yet made",
        "DELETE FROM worker_inventory WHERE fingerprint='fp'",
      ],
      [
        'a session',
        "INSERT INTO master_sessions(hash,account_id,permission_version,csrf,address,created_at,expires_at) VALUES('h',1,0,'c','a',0,1)",
      ],
      [
        'a lockout',
        "INSERT INTO sign_in_failures(key,failures,first_at) VALUES('ann',1,0)",
      ],
      [
        'a holder session',
        "INSERT INTO holders(id,sub,started_at,last_seen_at) VALUES('hs_1','key:1',0,1)",
      ],
      [
        'a node owed a session’s end',
        "INSERT INTO holder_unreached VALUES('fp1','hs_1',1)",
      ],
      [
        'the change log and its counter',
        "INSERT INTO change_log(entity,key,operation,at) VALUES('app','1','put',1)",
      ],
      [
        "a run's Masonfile",
        "INSERT INTO masonfiles(key,project_id,commit_sha,file,text,created_at) VALUES('k',1,'c','Masonfile.ts','x',0)",
      ],
      [
        "a VM host's free room",
        vmHost({ freeCores: 1, freeMemoryGb: 1, freeDiskGb: 1 }, 2),
      ],
      [
        "a VM's size and whether it runs",
        vmHost({ vms: [{ ...a, cpus: 8, running: false }, b] }),
      ],
      ['the order VMs are listed in', vmHost({ vms: [b, a] })],
      [
        'the rest of the inventory of a Mac without Tart',
        reported('mac', { vmHost: { ...MAC, freeDiskGb: 1 }, packages: ['x'] }),
      ],
    ] as const)
      assert.deepEqual(await moved(change), [], what)
    assert.deepEqual(BACKUP_LEAVES_OUT.columns, {
      automatic_branches: ['last_checked'],
      nodes: ['last_seen'],
      worker_inventory: ['inventory', 'updated'],
      test_storage: ['bytes', 'measured_at'],
      conditioners: ['last_seen', 'version', 'interfaces', 'last_error'],
    })
    // The digest of a whole backup follows its parts, and the backup key.
    const file = rig.snapshot(db)
    assert.equal(await contentDigest(file, KEY), runDigest(base, KEY))
    assert.notEqual(
      await contentDigest(rig.snapshot(db, "UPDATE nodes SET name='w2'"), KEY),
      runDigest(base, KEY),
    )
    assert.equal(
      changed(base, await rig.split(db, '', randomBytes(32))).length,
      base.length,
    )
    assert.notEqual(runDigest(base, randomBytes(32)), runDigest(base, KEY))
  })

  it('U13.25f tells values and rowids apart, and seals a table again after a migration', async () => {
    // Each type is told apart: text, a blob, a real and a null of the same
    // bytes, and integers past 2^53.
    const typed = new Set<string>()
    for (const value of [
      "'1'",
      "X'31'",
      '1.0',
      '1',
      'NULL',
      '9007199254740992',
      '9007199254740993',
    ]) {
      const db = rig.plain(
        `CREATE TABLE typed(v); INSERT INTO typed VALUES(${value})`,
      )
      typed.add(runDigest(await rig.split(db), KEY))
    }
    assert.equal(typed.size, 7)
    // The same rows under other rowids are another part.
    const loose = (rows: string): DatabaseSync =>
      rig.plain(`CREATE TABLE loose(a TEXT); INSERT INTO loose VALUES${rows}`)
    assert.deepEqual(
      changed(
        await rig.split(loose("('x'),('y')")),
        await rig.split(loose("('y'),('x')")),
      ),
      ['tables/loose.enc'],
    )

    const db = rig.master(`
      INSERT INTO accounts(id,name,created_at) VALUES(1,'Ann',0);
      INSERT INTO conditioners(name,host,port,cert_hash,root_key,version,interfaces,added_at,last_seen,last_error) VALUES('UDM','10.10.7.1',10443,'ch','rk','2.0.0','[]',0,1,'timed out');
      INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,last_seen) VALUES('fp','pk','ch','worker','127.0.0.1',1,'w1',0,1);`)
    const base = await rig.split(db)
    const paths = base.map((part) => part.path)
    const own = ['schema.enc', 'tables/conditioners.enc']
    for (const change of [
      'ALTER TABLE conditioners RENAME COLUMN host TO address',
      'ALTER TABLE conditioners DROP COLUMN last_error',
      'ALTER TABLE conditioners ADD COLUMN model TEXT',
    ])
      assert.deepEqual(changed(base, await rig.split(db, change)), own, change)
    // A left-out column renamed, as its migration's release would name it:
    // the digested rows are the same, and the part is another even so.
    const columns = BACKUP_LEAVES_OUT.columns as Record<
      string,
      readonly string[]
    >
    const kept = columns.conditioners!
    columns.conditioners = kept.map((name) =>
      name === 'last_error' ? 'last_failure' : name,
    )
    try {
      assert.deepEqual(
        changed(
          base,
          await rig.split(
            db,
            'ALTER TABLE conditioners RENAME COLUMN last_error TO last_failure',
          ),
        ),
        own,
      )
    } finally {
      columns.conditioners = kept
    }
    const tables = paths.filter((name) => name !== 'schema.enc').sort()
    const raised = await rig.split(
      db,
      `UPDATE meta SET value='${MASTER_SCHEMA + 1}' WHERE key='master_schema'`,
    )
    assert.deepEqual(changed(base, raised), tables)
    const versioned = await rig.split(db, 'PRAGMA user_version=99')
    assert.deepEqual(changed(base, versioned), ['schema.enc', ...tables])
    for (const parts of [raised, versioned])
      assert.deepEqual(
        parts.map((part) => part.path),
        paths,
      )
  })

  it('U13.25g keeps its boundaries while a left-out column grows', async () => {
    const db = rig.master()
    const insert = db.prepare(
      "INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,last_seen) VALUES(?,?,'c','worker','h',1,'n',0,1)",
    )
    for (let i = 0; i < 300; i++) insert.run(`fp${i}`, 'k'.repeat(2000))
    db.exec(
      reported('mac', { vmHost: MAC }) + reported('mac2', { vmHost: MAC }),
    )
    const before = await rig.split(db)
    assert.ok(of(before, 'nodes').length > 1)
    const after = await rig.split(
      db,
      "UPDATE nodes SET last_seen=1234567890123; UPDATE worker_inventory SET inventory=json_set(inventory,'$.packages',hex(zeroblob(200000)))",
    )
    assert.ok(of(after, 'worker_inventory')[0]!.plain.length > PART_BYTES)
    assert.deepEqual(digests(after), digests(before))
  })

  it('U13.25h refuses a damaged part and one that does not fit the schema, by name', async () => {
    const db = rig.plain(
      'CREATE TABLE t(id INTEGER PRIMARY KEY, v, r REAL); CREATE TABLE u(a); INSERT INTO t VALUES(1,1,1.5),(2,NULL,2.5); INSERT INTO u VALUES(1)',
    )
    const parts = await rig.split(db)
    const [schema, t] = [parts[0]!, of(parts, 't')[0]!]
    const refuse = (
      changedParts: Array<{ path: string; plain: Buffer }>,
      message: RegExp,
    ): void => {
      assert.throws(() => assembleParts(changedParts, rig.file()), message)
    }
    const damaged = /^Error: tables\/t\.enc is damaged$/
    for (let length = 0; length < t.plain.length; length++)
      refuse([schema, { ...t, plain: t.plain.subarray(0, length) }], damaged)
    refuse(
      [schema, { ...t, plain: Buffer.concat([t.plain, Buffer.alloc(5)]) }],
      damaged,
    )
    // Each value's type byte, replaced in turn.
    const at: number[] = []
    for (
      let offset = 0;
      offset < t.plain.length;
      offset += 5 + t.plain.readUInt32BE(offset + 1)
    )
      at.push(offset)
    const typed = (offset: number, type: number): Buffer => {
      const plain = Buffer.from(t.plain)
      plain[offset] = type
      return plain
    }
    for (const offset of at)
      refuse([schema, { ...t, plain: typed(offset, 9) }], damaged)
    // An integer that is none, a real of the wrong length, names and counts of another type.
    const [table, count, column, , , rowid] = at
    refuse([schema, { ...t, plain: typed(table!, 1) }], damaged)
    refuse([schema, { ...t, plain: typed(count!, 3) }], damaged)
    refuse([schema, { ...t, plain: typed(column!, 4) }], damaged)
    refuse([schema, { ...t, plain: typed(rowid!, 2) }], damaged)
    refuse(
      [schema, { ...t, path: 'tables/u.enc' }],
      /tables\/u\.enc is damaged/,
    )
    refuse(
      [schema, { ...schema, plain: Buffer.from('{') }],
      /schema\.enc is damaged/,
    )
    refuse(
      [{ ...schema, plain: Buffer.from('{"userVersion":1}') }],
      /schema\.enc is damaged/,
    )
    refuse(
      [
        {
          ...schema,
          plain: Buffer.from('{"userVersion":1,"tables":[null],"others":[]}'),
        },
      ],
      /schema\.enc is damaged/,
    )
    refuse([t, schema], /tables\/t\.enc comes before the schema/)
    refuse([], /The backup is missing schema\.enc/)
    // A part of another schema than the one beside it.
    const other = async (sql: string): Promise<BackupPart> =>
      (await rig.split(rig.plain(sql)))[0]!
    refuse(
      [await other('CREATE TABLE t(id INTEGER PRIMARY KEY, r REAL)'), t],
      /^Error: tables\/t\.enc holds t\.v, which the schema lacks$/,
    )
    refuse(
      [await other('CREATE TABLE u(a)'), t],
      /^Error: tables\/t\.enc holds t, which the schema lacks$/,
    )
    refuse(
      [
        await other(
          'CREATE TABLE t(id INTEGER PRIMARY KEY, v NOT NULL, r REAL)',
        ),
        t,
      ],
      /^Error: tables\/t\.enc does not fit the database: NOT NULL/,
    )
  })

  it('U13.25h tells a bad backup from a failure of this machine', () => {
    const sqlite = (errcode: number): Error =>
      Object.assign(new Error('refused'), { code: 'ERR_SQLITE_ERROR', errcode })
    // SQLITE_ERROR, _CORRUPT, _CONSTRAINT (and _CONSTRAINT_NOTNULL), _MISMATCH, _NOTADB
    for (const code of [1, 11, 19, 1299, 20, 26])
      assert.equal(isBadBackup(sqlite(code)), true, String(code))
    // SQLITE_PERM, _BUSY, _NOMEM, _READONLY, _IOERR (and _IOERR_READ, _WRITE), _FULL, _CANTOPEN
    for (const code of [3, 5, 7, 8, 10, 266, 778, 13, 14])
      assert.equal(isBadBackup(sqlite(code)), false, String(code))
    assert.equal(isBadBackup(new BadBackup('damaged')), true)
    assert.equal(isBadBackup(new Error('anything else')), false)
    assert.equal(
      isBadBackup(Object.assign(new Error('EIO'), { syscall: 'read' })),
      false,
    )

    for (const report of [
      'wrong # of entries in index i',
      'Tree 2 page 3: btreeInitPage() returns error code 11',
    ])
      assert.equal(isBadBackup(integrityError(report)), true, report)
    for (const report of [
      'Tree 2 page 3: unable to get the page. error code=266',
      'wrong # of entries in index i; Tree 2 page 3: btreeInitPage() returns error code 7',
      'Freelist: failed to get page 9',
    ])
      assert.equal(isBadBackup(integrityError(report)), false, report)
  })

  it('U13.25h reads back a manifest and refuses one no backup makes', () => {
    const sha256 = 'a'.repeat(64)
    const manifest = {
      createdAt: 5,
      parts: [
        { path: 'schema.enc', table: null, sha256 },
        { path: 'tables/audit/8192-12287.enc', table: 'audit', sha256 },
        { path: 'tables/audit/-8192--4097.enc', table: 'audit', sha256 },
        { path: 'tables/meta.enc', table: 'meta', sha256 },
      ],
    }
    assert.deepEqual(decodeManifest(encodeManifest(manifest)), manifest)
    const refuse = (value: unknown, message: RegExp): void => {
      assert.throws(
        () => decodeManifest(Buffer.from(JSON.stringify(value))),
        message,
      )
    }
    const damaged = /The backup's manifest is damaged/
    assert.throws(() => decodeManifest(Buffer.from('{')), damaged)
    refuse(null, damaged)
    refuse({ ...manifest }, damaged)
    refuse({ format: 2 }, /The backup is from a newer Mason version/)
    refuse({ format: 1, createdAt: 'x', parts: [] }, damaged)
    refuse({ format: 1, createdAt: 1 }, damaged)
    const part = (change: object): object => ({
      format: 1,
      createdAt: 1,
      parts: [{ path: 'tables/meta.enc', table: 'meta', sha256, ...change }],
    })
    refuse({ format: 1, createdAt: 1, parts: [null] }, damaged)
    refuse(part({ sha256: 'x' }), damaged)
    refuse(part({ table: 'audit' }), damaged)
    refuse(
      {
        format: 1,
        createdAt: 1,
        parts: [manifest.parts[0], manifest.parts[0]],
      },
      damaged,
    )
    for (const name of [
      '../schema.enc',
      '/etc/passwd',
      'tables/../meta.enc',
      'tables/meta/1.enc',
      'tables/meta.enc/x',
      'manifest.enc',
    ])
      refuse(part({ path: name }), /The backup's manifest names .*, not a part/)
  })

  it('U13.25i digests the schema as a part of its own', async () => {
    const db = rig.master(
      "INSERT INTO accounts(id,name,created_at) VALUES(1,'A',0)",
    )
    const base = await rig.split(db)
    assert.equal(base[0]!.path, 'schema.enc')
    assert.equal(base[0]!.table, null)
    const moves = async (change: string): Promise<boolean> =>
      changed(base, await rig.split(db, change)).includes('schema.enc')
    for (const change of [
      'CREATE TABLE extra(a)',
      'ALTER TABLE meta ADD COLUMN note TEXT',
      'CREATE INDEX extra ON accounts(name)',
      'DROP INDEX jobs_queue',
      'PRAGMA user_version=99',
    ])
      assert.equal(await moves(change), true, change)
    for (const change of [
      "UPDATE accounts SET name='B'",
      "INSERT INTO meta(key,value) VALUES('x','1')",
    ])
      assert.equal(await moves(change), false, change)
  })
})
