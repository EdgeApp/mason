import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync } from 'node:fs'
import { hostname } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'mocha'
import { LinkError, type Link, type MethodTable } from '../link/link.js'
import { controlRequest } from '../node/control.js'
import { cutMeshName, MESH_NAME_MAX, nodeName } from '../node/engine.js'
import { defaultPorts, type RunningNode } from '../node/serve.js'
import type { Identity } from '../node/identity.js'
import { newEcKey, spkiBase64, verifyMeshLeaf } from '../node/x509.js'
import type {
  MeshRenamePreview,
  MeshStatus,
  MeshUpdate,
} from '../shared/api/mesh.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { version } from '../version.js'
import { Backups } from './backup.js'
import { MasterDatabase } from './database.js'
import {
  BACKDATE_MS,
  ClusterMesh,
  meshCompatible,
  MeshRefusal,
  PUSH_DEBOUNCE_MS,
  PRUNE_AFTER_MS,
  relayed,
  RENEW_CHECK_MINUTES,
  testMachineOf,
} from './mesh.js'
import { MeshCa } from './meshCa.js'
import { localOperator } from './roles.js'
import {
  freeMeshName,
  IN_PROCESS,
  isMeshName,
  MASTER_MESH,
  meshMember,
  meshNameTaken,
  NodeRegistry,
  type NodeRecord,
} from './nodes.js'

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))
const HOUR = 3_600_000
const MINUTE = 60_000

/** A master database with a CA, a ClusterMesh over a fake registry, and a fake clock. */
async function meshOn(
  options: {
    grace?: number
    origin?: string
    meshPort?: number
    dataDir?: string
  } = {},
): Promise<{
  database: MasterDatabase
  ca: MeshCa
  mesh: ClusterMesh
  clock: { now: number }
  grace: { hours: number }
  nodes: NodeRecord[]
  links: Map<string, Link>
  logged: string[]
}> {
  const clock = { now: Date.UTC(2026, 11, 1, 12) }
  const database = new MasterDatabase(
    new DatabaseSync(':memory:'),
    () => clock.now,
  )
  const logged: string[] = []
  const backups = new Backups({
    master: database,
    dir: '/nonexistent',
    scratch: '/nonexistent',
    setting: (): undefined => undefined,
    fingerprint: 'mldsa65:mastermaster',
  })
  const ca = new MeshCa({
    master: database,
    backups,
    fingerprint: 'mldsa65:mastermaster',
    hostname: 'main.example',
    log: (line): void => {
      logged.push(line)
    },
  })
  await ca.ensure()
  const grace = { hours: options.grace ?? 72 }
  const nodes: NodeRecord[] = []
  const links = new Map<string, Link>()
  const mesh = new ClusterMesh({
    master: database,
    registry: {
      list: () => nodes,
      get: (fingerprint: string) =>
        nodes.find((entry) => entry.fingerprint === fingerprint),
      link: (fingerprint: string) => links.get(fingerprint),
      setMeshName: (fingerprint: string, meshName: string): void => {
        nodes.find((entry) => entry.fingerprint === fingerprint)!.meshName =
          meshName
        database.db
          .prepare('UPDATE nodes SET mesh_name=? WHERE fingerprint=?')
          .run(meshName, fingerprint)
      },
    } as unknown as NodeRegistry,
    ca,
    fingerprint: 'mldsa65:mastermaster',
    graceHours: (): number => grace.hours,
    origin: (): string | undefined => options.origin,
    ...(options.meshPort == null ? {} : { meshPort: options.meshPort }),
    ...(options.dataDir == null ? {} : { dataDir: options.dataDir }),
    log: (line): void => {
      logged.push(line)
    },
  })
  return { database, ca, mesh, clock, grace, nodes, links, logged }
}

const node = (
  fields: Partial<NodeRecord> & { fingerprint: string },
): NodeRecord => ({
  id: 1,
  role: 'worker',
  host: '192.0.2.5',
  port: 9310,
  name: 'node',
  type: '',
  labels: [],
  slots: 1,
  workspaceRoots: [],
  version,
  addedAt: 0,
  connected: true,
  meshName: 'alpha',
  meshPort: null,
  ...fields,
})

describe('Cluster mesh names', () => {
  it('nodeName slugs a host name; free names take -2, -3 … within 32 characters; the master’s name is taken', () => {
    assert.equal(nodeName('Build_Mac.local'), 'build-mac')
    assert.equal(nodeName('..'), 'hub')
    assert.equal(nodeName('x'.repeat(40)), 'x'.repeat(32))
    // A cut never leaves a name ending in -: a label past 32 whose 32nd
    // character is -, one of exactly 32 ending in -, and dashes at the cut.
    assert.equal(nodeName('a'.repeat(31) + '-bcd'), 'a'.repeat(31))
    assert.equal(nodeName('a'.repeat(32)), 'a'.repeat(32))
    assert.equal(nodeName('a'.repeat(31) + '-'), 'a'.repeat(31))
    assert.equal(nodeName('a'.repeat(29) + '---bcd'), 'a'.repeat(29))
    assert.equal(cutMeshName('abc-', 4), 'abc')
    assert.equal(cutMeshName('abc-def', 4), 'abc')
    assert.equal(cutMeshName('abc-def'), 'abc-def')
    assert(isMeshName('alpha-2'))
    assert(!isMeshName('Alpha'))
    assert(!isMeshName('a'.repeat(33)))
    const database = new MasterDatabase(new DatabaseSync(':memory:'))
    const db = database.db
    const insert = (
      fingerprint: string,
      meshName: string | null,
      host = '192.0.2.1',
      removed = 0,
    ): void => {
      db.prepare(
        'INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,mesh_name,removed) VALUES(?,?,?,?,?,?,?,?,?,?)',
      ).run(fingerprint, '', '', 'worker', host, 1, 'n', 0, meshName, removed)
    }
    assert.equal(freeMeshName(db, 'alpha'), 'alpha')
    insert('mldsa65:a', 'alpha')
    assert.equal(freeMeshName(db, 'alpha'), 'alpha-2')
    insert('mldsa65:b', 'alpha-2')
    assert.equal(freeMeshName(db, 'alpha'), 'alpha-3')
    // Its own name is free to itself.
    assert.equal(freeMeshName(db, 'alpha', 'mldsa65:a'), 'alpha')
    // A removed node and the in-process worker take no name.
    insert('mldsa65:c', 'gone', '192.0.2.3', 1)
    insert('mldsa65:d', 'local', IN_PROCESS)
    assert.equal(freeMeshName(db, 'gone'), 'gone')
    assert.equal(freeMeshName(db, 'local'), 'local')
    // A long base is cut so the suffix fits, without a dash before it.
    const long = 'b'.repeat(32)
    insert('mldsa65:e', long)
    const next = freeMeshName(db, long)
    assert.equal(next.length, 32)
    assert.equal(next, 'b'.repeat(30) + '-2')
    const cut = 'b'.repeat(29) + '-cc'
    insert('mldsa65:h', cut)
    assert.equal(freeMeshName(db, cut), 'b'.repeat(29) + '-2')
    const dashed = 'd'.repeat(30) + '-e'
    insert('mldsa65:f', dashed)
    assert.equal(freeMeshName(db, dashed), 'd'.repeat(30) + '-2')
    // The master's name is taken for every node, and free to the master.
    db.prepare(
      "INSERT INTO mesh_ca(id,master_name,certificate,private_key,created_at) VALUES(1,'main','c','k',0)",
    ).run()
    assert(meshNameTaken(db, 'main'))
    assert(!meshNameTaken(db, 'main', MASTER_MESH))
    assert.equal(freeMeshName(db, 'main'), 'main-2')
    // `master` names the master in every command: a node on a host named
    // master is suffixed, and no node is renamed to it.
    assert(meshNameTaken(db, 'master', 'mldsa65:a'))
    assert.equal(
      freeMeshName(db, nodeName('master.example'), 'mldsa65:m'),
      'master-2',
    )
    assert(!meshNameTaken(db, 'master', MASTER_MESH))
    // A re-paired node keeps its stored name unless another member took it.
    assert.equal(freeMeshName(db, 'alpha-2', 'mldsa65:b'), 'alpha-2')
    db.prepare("UPDATE nodes SET removed=1 WHERE fingerprint='mldsa65:b'").run()
    insert('mldsa65:g', 'alpha-2')
    assert.equal(freeMeshName(db, 'alpha-2', 'mldsa65:b'), 'alpha-2-2')
    assert(meshMember({ removed: 0, host: '192.0.2.1' }))
    assert(!meshMember({ removed: 1, host: '192.0.2.1' }))
    assert(!meshMember({ removed: 0, host: IN_PROCESS }))
  })

  it('a master and two nodes on one long-named host are <name>, <name>-2 and <name>-3, each within 32 and never ending in -', () => {
    const database = new MasterDatabase(new DatabaseSync(':memory:'))
    const db = database.db
    // The host's first label is 31 characters followed by -: the 32nd.
    const host = 'iad20-gt1019-c9b6054a-1c91-4e98-7f3a0c1d.example'
    const base = nodeName(host)
    assert.equal(base, 'iad20-gt1019-c9b6054a-1c91-4e98')
    const names: string[] = []
    const masterName = freeMeshName(db, base, MASTER_MESH)
    db.prepare(
      'INSERT INTO mesh_ca(id,master_name,certificate,private_key,created_at) VALUES(1,?,?,?,0)',
    ).run(masterName, 'c', 'k')
    names.push(masterName)
    for (const [n, fingerprint] of [
      [2, 'mldsa65:a'],
      [3, 'mldsa65:b'],
    ] as const) {
      const meshName = freeMeshName(db, base, fingerprint)
      assert.equal(meshName, `${'iad20-gt1019-c9b6054a-1c91-4e9'}-${n}`)
      db.prepare(
        'INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,mesh_name) VALUES(?,?,?,?,?,?,?,?,?)',
      ).run(fingerprint, '', '', 'worker', '192.0.2.1', 1, 'n', 0, meshName)
      names.push(meshName)
    }
    assert.deepEqual(names, [
      'iad20-gt1019-c9b6054a-1c91-4e98',
      'iad20-gt1019-c9b6054a-1c91-4e9-2',
      'iad20-gt1019-c9b6054a-1c91-4e9-3',
    ])
    for (const name of names) {
      assert(isMeshName(name), name)
      assert(name.length <= MESH_NAME_MAX, name)
      assert(!name.endsWith('-'), name)
      assert(!name.includes('--'), name)
    }
    // The master's own name is free to itself at its next start.
    assert.equal(freeMeshName(db, base, MASTER_MESH), masterName)
  })

  it('the master’s name comes from its host name, suffixed when a node took it', async () => {
    const t = await meshOn()
    assert.equal(t.ca.row()!.masterName, 'main')
    const database = new MasterDatabase(new DatabaseSync(':memory:'))
    database.db
      .prepare(
        "INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,mesh_name) VALUES('mldsa65:n','','','worker','192.0.2.1',1,'n',0,'main')",
      )
      .run()
    const ca = new MeshCa({
      master: database,
      backups: new Backups({
        master: database,
        dir: '/nonexistent',
        scratch: '/nonexistent',
        setting: (): undefined => undefined,
        fingerprint: 'mldsa65:x',
      }),
      fingerprint: 'mldsa65:x',
      hostname: 'Main',
      log: (): void => undefined,
    })
    assert.equal((await ca.ensure())!.masterName, 'main-2')
  })

  it('meshCompatible: the same major and minors one apart; otherwise why', () => {
    assert.equal(meshCompatible('1.4.0', '1.5.2'), undefined)
    assert.equal(meshCompatible('1.4.0', '1.3.9-beta.1'), undefined)
    assert.equal(
      meshCompatible('1.4.0', '1.6.0'),
      'more than one minor version apart',
    )
    assert.equal(meshCompatible('1.4.0', '2.4.0'), 'another major version')
    assert.equal(meshCompatible('1.4.0', 'next'), 'unreadable version "next"')
    assert.equal(meshCompatible('x', '1.4.0'), 'unreadable version "x"')
  })
})

describe('Cluster mesh certificates', () => {
  it('issues a node a certificate, and a new one only for a new key, name, grace or CA, or past half its life', async () => {
    const t = await meshOn()
    const key = spkiBase64(newEcKey().privateKey)
    const first = t.mesh.certify('mldsa65:n', 'alpha', key)!
    const ca = t.ca.row()!
    assert.equal(
      verifyMeshLeaf(ca.certificate, first.certificate, 'alpha'),
      undefined,
    )
    assert.equal(first.notBefore, t.clock.now - BACKDATE_MS)
    assert.equal(first.notAfter, t.clock.now + 72 * HOUR)
    assert.equal(
      new Date(new X509Certificate(first.certificate).validTo).getTime(),
      first.notAfter,
    )
    // The same key with more than half left: the same certificate.
    t.clock.now += 30 * HOUR
    assert.equal(
      t.mesh.certify('mldsa65:n', 'alpha', key)!.serial,
      first.serial,
    )
    // Less than half left: a new one.
    t.clock.now += 7 * HOUR
    const renewed = t.mesh.certify('mldsa65:n', 'alpha', key)!
    assert.notEqual(renewed.serial, first.serial)
    // A new key, a new name: new ones.
    const other = spkiBase64(newEcKey().privateKey)
    const rekeyed = t.mesh.certify('mldsa65:n', 'alpha', other)!
    assert.notEqual(rekeyed.serial, renewed.serial)
    const renamed = t.mesh.certify('mldsa65:n', 'bravo', other)!
    assert.notEqual(renamed.serial, rekeyed.serial)
    assert.equal(
      verifyMeshLeaf(ca.certificate, renamed.certificate, 'bravo'),
      undefined,
    )
    // offlineGraceHours changed: a new one with the new lifetime.
    t.grace.hours = 24
    const regraced = t.mesh.certify('mldsa65:n', 'bravo', other)!
    assert.notEqual(regraced.serial, renamed.serial)
    assert.equal(regraced.notAfter, t.clock.now + 24 * HOUR)
    assert.equal(
      t.mesh.certify('mldsa65:n', 'bravo', other)!.serial,
      regraced.serial,
    )
    // Each issue is a row.
    assert.equal(
      (
        t.database.db
          .prepare(
            "SELECT count(*) AS n FROM mesh_certificates WHERE node_fingerprint='mldsa65:n'",
          )
          .get() as { n: number }
      ).n,
      5,
    )
    // A certificate from another CA (the master restored without it): a new one.
    t.database.db.prepare('DELETE FROM mesh_ca').run()
    t.clock.now += MINUTE
    await t.ca.ensure()
    const newCa = t.ca.row()!
    assert.notEqual(newCa.certificate, ca.certificate)
    const reissued = t.mesh.certify('mldsa65:n', 'bravo', other)!
    assert.notEqual(reissued.serial, regraced.serial)
    assert.equal(
      verifyMeshLeaf(newCa.certificate, reissued.certificate, 'bravo'),
      undefined,
    )
    // Without a CA, nothing is issued.
    t.database.db.prepare('DELETE FROM mesh_ca').run()
    assert.equal(t.mesh.certify('mldsa65:n', 'bravo', other), undefined)
    assert.equal(t.mesh.issueOwn(), undefined)
  })

  it('the hourly prune drops rows expired more than a day ago, and the master holds only each member’s newest certificate', async () => {
    const t = await meshOn({ grace: 1 })
    const key = spkiBase64(newEcKey().privateKey)
    // The certificates the master holds in memory, by member.
    const held = (): Record<string, string> =>
      Object.fromEntries(
        [
          ...(
            t.mesh as unknown as {
              issued: Map<string, { serial: string }>
            }
          ).issued,
        ].map(([fingerprint, { serial }]) => [fingerprint, serial]),
      )
    const gone = t.mesh.certify('mldsa65:gone', 'gone', key)!
    const old = t.mesh.certify('mldsa65:n', 'alpha', key)!
    t.clock.now += 2 * HOUR
    const fresh = t.mesh.certify('mldsa65:n', 'alpha', key)!
    // A renewal replaces the member's held certificate.
    assert.deepEqual(held(), {
      'mldsa65:gone': gone.serial,
      'mldsa65:n': fresh.serial,
    })
    const serials = (): string[] =>
      (
        t.database.db
          .prepare('SELECT serial FROM mesh_certificates ORDER BY serial')
          .all() as Array<{ serial: string }>
      ).map((row) => row.serial)
    t.mesh.prune()
    assert.deepEqual(serials(), [gone.serial, old.serial, fresh.serial].sort())
    t.clock.now = old.notAfter + PRUNE_AFTER_MS + 1
    t.mesh.prune()
    assert.deepEqual(serials(), [fresh.serial])
    // A member whose certificate's row went is held no more.
    assert.deepEqual(held(), { 'mldsa65:n': fresh.serial })
  })

  for (const offset of [0, 1, 14, 14.9])
    it(`offlineGraceHours 1: checks every ${RENEW_CHECK_MINUTES} minutes keep a node issued ${offset} minutes after a check, and the master, always certified`, async () => {
      const t = await meshOn({ grace: 1 })
      const key = spkiBase64(newEcKey().privateKey)
      const start = t.clock.now
      t.mesh.check()
      t.clock.now = start + offset * MINUTE
      t.mesh.certify('mldsa65:n', 'alpha', key)
      t.nodes.push(node({ fingerprint: 'mldsa65:n', meshName: 'alpha' }))
      const held = (
        fingerprint: string,
      ): { serial: string; notBefore: number; notAfter: number } => {
        const row = t.mesh.latest(fingerprint)!
        return {
          serial: row.serial,
          notBefore: row.not_before,
          notAfter: row.not_after,
        }
      }
      const end = start + 3 * HOUR
      let nextCheck = start + RENEW_CHECK_MINUTES * MINUTE
      for (let at = t.clock.now; at <= end; at += 30_000) {
        t.clock.now = at
        if (at >= nextCheck) {
          const before = {
            node: held('mldsa65:n'),
            master: held('mldsa65:mastermaster'),
          }
          t.mesh.check()
          for (const who of ['node', 'master'] as const) {
            const now = held(
              who === 'node' ? 'mldsa65:n' : 'mldsa65:mastermaster',
            )
            if (now.serial !== before[who].serial) {
              // Renewed only once less than half its lifetime was left.
              const life = before[who].notAfter - before[who].notBefore
              assert(
                before[who].notAfter - at < life / 2,
                `${who} renewed at ${(at - start) / MINUTE} min with more than half left`,
              )
            }
          }
          nextCheck += RENEW_CHECK_MINUTES * MINUTE
        }
        for (const fingerprint of ['mldsa65:n', 'mldsa65:mastermaster'])
          assert(
            held(fingerprint).notAfter > at,
            `${fingerprint} expired at ${(at - start) / MINUTE} min`,
          )
      }
    })

  it('GET /api/v2/mesh’s status: the CA, the master and members with their certificates and refusals, and the revoked serials, never a key', async () => {
    const t = await meshOn()
    assert.equal(t.mesh.status().members[0]!.meshReady, false)
    t.mesh.check()
    const key = spkiBase64(newEcKey().privateKey)
    const issued = t.mesh.certify('mldsa65:alpha', 'alpha', key)!
    t.nodes.push(
      node({
        fingerprint: 'mldsa65:alpha',
        meshName: 'alpha',
        connected: true,
      }),
      node({
        fingerprint: 'mldsa65:old',
        meshName: 'old',
        connected: false,
        version: '0.1.0',
      }),
      node({ fingerprint: 'mldsa65:unnamed', meshName: null }),
      node({
        fingerprint: 'mldsa65:mastermaster',
        host: IN_PROCESS,
        meshName: null,
      }),
    )
    const gone = t.mesh.certify('mldsa65:gone', 'gone', key)!
    t.database.db
      .prepare('UPDATE mesh_certificates SET revoked_at=? WHERE serial=?')
      .run(t.clock.now, gone.serial)
    const status = t.mesh.status()
    assert.equal(status.state, 'unbacked')
    assert.equal(status.ca!.masterName, 'main')
    assert.deepEqual(
      status.members.map((member) => [
        member.name,
        member.role,
        member.meshReady,
        member.connected,
      ]),
      [
        ['main', 'master', true, true],
        ['alpha', 'worker', true, true],
        ['old', 'worker', false, false],
      ],
    )
    assert.deepEqual(status.members[1]!.certificate, {
      serial: issued.serial,
      notBefore: issued.notBefore,
      notAfter: issued.notAfter,
    })
    assert.equal(status.members[1]!.addr, '')
    assert.equal(status.members[1]!.via, 'direct')
    assert.equal(status.members[2]!.refused, 'another major version')
    assert.deepEqual(status.revoked, [
      {
        serial: gone.serial,
        name: 'gone',
        revokedAt: t.clock.now,
        notAfter: gone.notAfter,
      },
    ])
    assert(!JSON.stringify(status).includes('PRIVATE KEY'))
    // An expired certificate is not shown as current.
    t.clock.now = issued.notAfter + 1
    assert.equal(t.mesh.status().members[1]!.certificate, undefined)
    assert.deepEqual(t.mesh.status().revoked, [])
  })

  it('a failing check is logged, not thrown', async () => {
    const t = await meshOn()
    t.database.db.exec('DROP TABLE mesh_certificates')
    t.mesh.check()
    assert.match(t.logged.at(-1)!, /^mesh: the certificate check failed: /)
  })
})

describe('Cluster mesh names on a running cluster', function () {
  this.timeout(120_000)
  let c: Cluster
  const base = nodeName(hostname())
  const suffixed = (n: number): string =>
    `${base.slice(0, 32 - `-${n}`.length).replace(/-+$/, '')}-${n}`
  before(async () => {
    c = await cluster(root('mesh-names-'), {
      coWorker: true,
      workers: [{ name: 'w1' }, { name: 'w2' }],
    })
  })
  after(async () => {
    await c?.close()
  })
  const meshNameOf = (fingerprint: string): string | null =>
    (
      c.master
        .master!.database.db.prepare(
          'SELECT mesh_name FROM nodes WHERE fingerprint=?',
        )
        .get(fingerprint) as { mesh_name: string | null }
    ).mesh_name

  it('the master is named from its host name, and nodes paired on the same host take -2 and -3', async () => {
    const master = c.master.master!
    await c.until(() => master.meshCa.row() != null, 5000, 'the CA')
    assert.equal(master.meshCa.row()!.masterName, base)
    assert.equal(meshNameOf(c.fingerprint('w1')), suffixed(2))
    assert.equal(meshNameOf(c.fingerprint('w2')), suffixed(3))
    const status = (await controlRequest(
      c.master.dir,
      'mesh.status',
      {},
    )) as MeshStatus
    assert.deepEqual(
      status.members.map((member) => [member.name, member.role]),
      [
        [base, 'master'],
        [suffixed(2), 'worker'],
        [suffixed(3), 'worker'],
      ],
    )
    // The master's own certificate is issued in process, from its mesh
    // key; each node's once it answered for its key at its link up.
    assert.equal(status.members[0]!.meshReady, true)
    await c.until(
      () => master.mesh.status().members.every((member) => member.meshReady),
      10_000,
      'every member mesh-ready',
    )
  })

  it('in-process co-worker: it is never named, and a migrated master’s co-worker row stays unnamed after its link up', async () => {
    const master = c.master.master!
    const fingerprint = master.registry.identity.fingerprint
    const local = master.registry
      .list()
      .find((entry) => entry.host === IN_PROCESS)!
    assert.equal(local.fingerprint, fingerprint)
    assert.equal(local.meshName, null)
    assert.equal(meshNameOf(fingerprint), null)
    const listed = (await controlRequest(
      c.master.dir,
      'nodes.list',
      {},
    )) as NodeRecord[]
    assert.equal(
      listed.find((entry) => entry.host === IN_PROCESS)!.meshName,
      null,
    )
    // A migrated master: its row's name NULL (as migration 42 leaves it), the master restarts.
    await c.restartMaster()
    assert.equal(meshNameOf(fingerprint), null)
    assert.equal(c.master.master!.meshCa.row()!.masterName, base)
    assert(
      !c.master
        .master!.mesh.status()
        .members.some((member) => member.name === suffixed(4)),
    )
  })

  it('a migrated node is named at its first link up from the handshake’s host name, not from nodes.name', async () => {
    const master = (): NonNullable<typeof c.master.master> => c.master.master!
    const db = (): DatabaseSync => master().database.db
    for (const name of ['w1', 'w2'])
      db()
        .prepare(
          "UPDATE nodes SET mesh_name=NULL, name='Renamed by an admin' WHERE fingerprint=?",
        )
        .run(c.fingerprint(name))
    await c.drop('w1', 50)
    await c.until(
      () => meshNameOf(c.fingerprint('w1')) != null,
      10_000,
      'w1 named',
    )
    assert.equal(meshNameOf(c.fingerprint('w1')), suffixed(2))
    await c.drop('w2', 50)
    await c.until(
      () => meshNameOf(c.fingerprint('w2')) != null,
      10_000,
      'w2 named',
    )
    assert.equal(meshNameOf(c.fingerprint('w2')), suffixed(3))
    const shown = await c.api('GET', '/api/v2/nodes')
    assert.equal(shown.status, 200, shown.text)
    const w1 = (
      shown.json as Array<{
        fingerprint: string
        meshName: string | null
        meshPort: number | null
      }>
    ).find((entry) => entry.fingerprint === c.fingerprint('w1'))!
    assert.equal(w1.meshName, suffixed(2))
    // The port it gave with its mesh key.
    assert.equal(w1.meshPort, defaultPorts.mesh)
  })
})

/** A link the master's mesh asks and sends to, answering `mesh.key` as told. */
class FakeLink {
  closed = false
  readonly events: Array<{ name: string; params: MeshUpdate }> = []
  readonly asked: string[] = []
  constructor(
    public answer: () => unknown = (): unknown => {
      throw new LinkError('Unknown method mesh.key', 'not_allowed')
    },
  ) {}
  async request(method: string): Promise<unknown> {
    this.asked.push(method)
    return this.answer()
  }
  event(name: string, params: MeshUpdate): void {
    this.events.push({ name, params })
  }
  last(): MeshUpdate | undefined {
    return this.events.at(-1)?.params
  }
}

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

describe('Cluster mesh pushes', () => {
  it('on link up the master asks mesh.key, records the port, issues, and sends the update with every other member', async () => {
    const t = await meshOn({ origin: 'https://192.0.2.1:9300', meshPort: 9330 })
    const key = spkiBase64(newEcKey().privateKey)
    t.nodes.push(
      node({ fingerprint: 'mldsa65:a', meshName: 'alpha', host: '192.0.2.11' }),
      node({
        fingerprint: 'mldsa65:b',
        meshName: 'bravo',
        host: '2001:db8::12',
        meshPort: 9331,
      }),
      // A link-local address, paired with its zone.
      node({
        fingerprint: 'mldsa65:c',
        meshName: 'charlie',
        host: 'fe80::1%en0',
        meshPort: 9332,
      }),
    )
    const link = new FakeLink(() => ({ publicKey: key, port: 9330 }))
    t.links.set('mldsa65:a', link as unknown as Link)
    await t.mesh.linkUp('mldsa65:a', link as unknown as Link)
    assert.deepEqual(link.asked, ['mesh.key'])
    const update = link.last()!
    assert.equal(link.events[0]!.name, 'mesh.update')
    assert.equal(update.name, 'alpha')
    assert.equal(update.ca, t.ca.row()!.certificate)
    assert.equal(
      verifyMeshLeaf(update.ca, update.certificate, 'alpha', undefined),
      undefined,
    )
    assert.deepEqual(update.peers, [
      { name: 'main', addr: 'https://192.0.2.1:9330', version, via: 'direct' },
      {
        name: 'bravo',
        addr: 'https://[2001:db8::12]:9331',
        version,
        via: 'direct',
      },
      {
        name: 'charlie',
        addr: 'https://[fe80::1%25en0]:9332',
        version,
        via: 'direct',
      },
    ])
    assert.deepEqual(update.revoked, [])
    // The master without an origin has no address.
    const bare = await meshOn()
    assert.equal(bare.mesh.peers()[0]!.addr, '')
    // An in-process worker, a node without a name, or an unknown one is never asked.
    for (const fields of [
      { fingerprint: 'mldsa65:local', host: IN_PROCESS, meshName: null },
      { fingerprint: 'mldsa65:unnamed', meshName: null },
    ]) {
      t.nodes.push(node(fields))
      const other = new FakeLink(() => ({ publicKey: key, port: 9330 }))
      await t.mesh.linkUp(fields.fingerprint, other as unknown as Link)
      assert.deepEqual(other.asked, [])
    }
    await t.mesh.linkUp('mldsa65:nobody', link as unknown as Link)
    assert.equal(link.asked.length, 1)
  })

  it('NoMac member: its addr is empty in every peer list and in GET /api/v2/mesh, the others keep theirs, and it is still certified', async () => {
    const t = await meshOn({ origin: 'https://192.0.2.1:9300', meshPort: 9330 })
    t.nodes.push(
      node({
        fingerprint: 'mldsa65:mac',
        meshName: 'mac',
        host: 'nomac:session-1',
        meshPort: 9330,
      }),
      node({
        fingerprint: 'mldsa65:a',
        meshName: 'alpha',
        host: '192.0.2.11',
        meshPort: 9330,
      }),
    )
    const mac = new FakeLink(() => ({
      publicKey: spkiBase64(newEcKey().privateKey),
      port: 9330,
    }))
    const alpha = new FakeLink(() => ({
      publicKey: spkiBase64(newEcKey().privateKey),
      port: 9330,
    }))
    t.links.set('mldsa65:mac', mac as unknown as Link)
    t.links.set('mldsa65:a', alpha as unknown as Link)
    await t.mesh.linkUp('mldsa65:mac', mac as unknown as Link)
    await t.mesh.linkUp('mldsa65:a', alpha as unknown as Link)
    const byName = (update: MeshUpdate): Record<string, string> =>
      Object.fromEntries(update.peers.map((peer) => [peer.name, peer.addr]))
    assert.deepEqual(byName(alpha.last()!), {
      main: 'https://192.0.2.1:9330',
      mac: '',
    })
    assert.deepEqual(byName(mac.last()!), {
      main: 'https://192.0.2.1:9330',
      alpha: 'https://192.0.2.11:9330',
    })
    const status = t.mesh.status()
    assert.deepEqual(
      status.members.map((member) => [member.name, member.addr]),
      [
        ['main', 'https://192.0.2.1:9330'],
        ['mac', ''],
        ['alpha', 'https://192.0.2.11:9330'],
      ],
    )
    assert(status.members[1]!.certificate != null)
  })

  it('U4.3 relayed member: via relay on every pair with a relayed end and the placeholder addr in peer lists; direct pairs stay direct; GET /api/v2/mesh shows it via relay with no addr', async () => {
    const t = await meshOn({ origin: 'https://192.0.2.1:9300', meshPort: 9330 })
    t.nodes.push(
      node({
        fingerprint: 'mldsa65:v',
        meshName: 'vee',
        host: 'machine:tm-abcdef2345',
        port: 19816,
        meshPort: 19826,
      }),
      node({
        fingerprint: 'mldsa65:v2',
        meshName: 'vee2',
        host: 'machine:tm-bcdefg3456',
        meshPort: 19827,
      }),
      node({
        fingerprint: 'mldsa65:a',
        meshName: 'alpha',
        host: '192.0.2.11',
        meshPort: 9330,
      }),
      node({
        fingerprint: 'mldsa65:mac',
        meshName: 'mac',
        host: 'nomac:session-1',
        meshPort: 9330,
      }),
    )
    const links = new Map<string, FakeLink>()
    for (const fingerprint of [
      'mldsa65:v',
      'mldsa65:v2',
      'mldsa65:a',
      'mldsa65:mac',
    ]) {
      const link = new FakeLink(() => ({
        publicKey: spkiBase64(newEcKey().privateKey),
        port: 9330,
      }))
      links.set(fingerprint, link)
      t.links.set(fingerprint, link as unknown as Link)
      await t.mesh.linkUp(fingerprint, link as unknown as Link)
    }
    const peers = (fingerprint: string): Record<string, [string, string]> =>
      Object.fromEntries(
        links
          .get(fingerprint)!
          .last()!
          .peers.map((peer) => [peer.name, [peer.via, peer.addr]]),
      )
    // To a direct member: the relayed peers via relay with the placeholder.
    assert.deepEqual(peers('mldsa65:a'), {
      main: ['direct', 'https://192.0.2.1:9330'],
      vee: ['relay', 'https://relay.invalid:19826'],
      vee2: ['relay', 'https://relay.invalid:19827'],
      mac: ['direct', ''],
    })
    // To a relayed member: every peer via relay, the other relayed one too.
    assert.deepEqual(peers('mldsa65:v'), {
      main: ['relay', 'https://192.0.2.1:9330'],
      vee2: ['relay', 'https://relay.invalid:19827'],
      alpha: ['relay', 'https://192.0.2.11:9330'],
      mac: ['relay', ''],
    })
    assert.deepEqual(peers('mldsa65:mac'), {
      main: ['direct', 'https://192.0.2.1:9330'],
      vee: ['relay', 'https://relay.invalid:19826'],
      vee2: ['relay', 'https://relay.invalid:19827'],
      alpha: ['direct', 'https://192.0.2.11:9330'],
    })
    // The master's own update follows the same rule.
    const own = t.mesh.updateFor('main', {
      certificate: '',
      serial: '1',
      notBefore: 0,
      notAfter: 0,
    })
    assert.deepEqual(
      own.peers.map((peer) => [peer.name, peer.via]),
      [
        ['vee', 'relay'],
        ['vee2', 'relay'],
        ['alpha', 'direct'],
        ['mac', 'direct'],
      ],
    )
    const status = t.mesh.status()
    assert.deepEqual(
      status.members.map((member) => [member.name, member.via, member.addr]),
      [
        ['main', 'direct', 'https://192.0.2.1:9330'],
        ['vee', 'relay', ''],
        ['vee2', 'relay', ''],
        ['alpha', 'direct', 'https://192.0.2.11:9330'],
        ['mac', 'direct', ''],
      ],
    )
    assert.equal(relayed(t.nodes[0]!), 'machine:tm-abcdef2345')
    assert.equal(testMachineOf(t.nodes[0]!), 'tm-abcdef2345')
    assert.equal(relayed(t.nodes[2]!), undefined)
    assert.equal(testMachineOf(t.nodes[2]!), undefined)
  })

  it('M6 VM-host pool machines (vm:<name>, Tart on softnet or Proxmox) are relayed: the placeholder addr and via relay in every peer list, the master’s own included; their own lists are all via relay; GET /api/v2/mesh shows them via relay with no addr', async () => {
    const t = await meshOn({ meshPort: 9330 })
    t.nodes.push(
      node({
        fingerprint: 'mldsa65:t',
        meshName: 'tart-1',
        host: 'vm:mason-pool-tag-tart-gpu-10',
        port: 9310,
        meshPort: 9330,
      }),
      node({
        fingerprint: 'mldsa65:p',
        meshName: 'pve-1',
        host: 'vm:mason-pool-tag-pve-browsers-3',
        port: 9310,
        meshPort: 9330,
      }),
      node({
        fingerprint: 'mldsa65:a',
        meshName: 'alpha',
        host: '192.0.2.11',
        meshPort: 9330,
      }),
    )
    const links = new Map<string, FakeLink>()
    for (const fingerprint of ['mldsa65:t', 'mldsa65:p', 'mldsa65:a']) {
      const link = new FakeLink(() => ({
        publicKey: spkiBase64(newEcKey().privateKey),
        port: 9330,
      }))
      links.set(fingerprint, link)
      t.links.set(fingerprint, link as unknown as Link)
      await t.mesh.linkUp(fingerprint, link as unknown as Link)
    }
    const peers = (fingerprint: string): Record<string, [string, string]> =>
      Object.fromEntries(
        links
          .get(fingerprint)!
          .last()!
          .peers.map((peer) => [peer.name, [peer.via, peer.addr]]),
      )
    // No origin: the master has no address, which a relayed VM never needs.
    assert.deepEqual(peers('mldsa65:a'), {
      main: ['direct', ''],
      'tart-1': ['relay', 'https://relay.invalid:9330'],
      'pve-1': ['relay', 'https://relay.invalid:9330'],
    })
    assert.deepEqual(peers('mldsa65:t'), {
      main: ['relay', ''],
      'pve-1': ['relay', 'https://relay.invalid:9330'],
      alpha: ['relay', 'https://192.0.2.11:9330'],
    })
    const own = t.mesh.updateFor('main', {
      certificate: '',
      serial: '1',
      notBefore: 0,
      notAfter: 0,
    })
    assert.deepEqual(
      own.peers.map((peer) => [peer.name, peer.via, peer.addr]),
      [
        ['tart-1', 'relay', 'https://relay.invalid:9330'],
        ['pve-1', 'relay', 'https://relay.invalid:9330'],
        ['alpha', 'direct', 'https://192.0.2.11:9330'],
      ],
    )
    assert.deepEqual(
      t.mesh
        .status()
        .members.map((member) => [member.name, member.via, member.addr]),
      [
        ['main', 'direct', ''],
        ['tart-1', 'relay', ''],
        ['pve-1', 'relay', ''],
        ['alpha', 'direct', 'https://192.0.2.11:9330'],
      ],
    )
    assert.equal(relayed(t.nodes[0]!), 'vm:mason-pool-tag-tart-gpu-10')
    assert.equal(testMachineOf(t.nodes[0]!), undefined)
    // A NoMac Mac is reached through NoMac's gateway, not relayed.
    assert.equal(relayed({ host: 'nomac:session-1' }), undefined)
  })

  it('U4.4 a relayed node removed: the next push drops it and its certificate is revoked', async () => {
    const t = await meshOn({ origin: 'https://192.0.2.1:9300', meshPort: 9330 })
    const registry = new NodeRegistry(
      t.database.db,
      { fingerprint: 'mldsa65:mastermaster' } as Identity,
      { methods: (): MethodTable => ({}), now: (): number => t.clock.now },
    )
    const insert = t.database.db.prepare(
      "INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,version,labels,mesh_name,mesh_port) VALUES(?,'','','worker',?,?,?,0,?,'[]',?,?)",
    )
    insert.run(
      'mldsa65:v',
      'machine:tm-abcdef2345',
      19816,
      'v',
      version,
      'vee',
      19826,
    )
    insert.run('mldsa65:a', '192.0.2.11', 9310, 'a', version, 'alpha', 9330)
    const mesh = new ClusterMesh({
      master: t.database,
      registry,
      ca: t.ca,
      fingerprint: 'mldsa65:mastermaster',
      graceHours: (): number => 72,
      origin: (): string => 'https://192.0.2.1:9300',
      meshPort: 9330,
      log: (): void => undefined,
    })
    const alpha = new FakeLink(() => ({
      publicKey: spkiBase64(newEcKey().privateKey),
      port: 9330,
    }))
    const vee = new FakeLink(() => ({
      publicKey: spkiBase64(newEcKey().privateKey),
      port: 19826,
    }))
    const linked = new Map<string, FakeLink>([
      ['mldsa65:v', vee],
      ['mldsa65:a', alpha],
    ])
    registry.link = (fingerprint): Link | undefined =>
      linked.get(fingerprint) as unknown as Link | undefined
    await mesh.linkUp('mldsa65:v', vee as unknown as Link)
    await mesh.linkUp('mldsa65:a', alpha as unknown as Link)
    assert.deepEqual(
      alpha.last()!.peers.map((peer) => [peer.name, peer.via]),
      [
        ['main', 'direct'],
        ['vee', 'relay'],
      ],
    )
    const serial = mesh.latest('mldsa65:v')!.serial
    registry.remove('mldsa65:v')
    const shared = mesh.updateFor('alpha', {
      certificate: '',
      serial: '1',
      notBefore: 0,
      notAfter: 0,
    })
    assert.deepEqual(
      shared.peers.map((peer) => peer.name),
      ['main'],
    )
    assert(shared.revoked.includes(serial))
    assert.equal(mesh.latest('mldsa65:v'), undefined)
  })

  it('a node answering not_allowed is logged once per link and left out of every list until it answers', async () => {
    const t = await meshOn()
    const key = spkiBase64(newEcKey().privateKey)
    t.nodes.push(
      node({ fingerprint: 'mldsa65:old', meshName: 'old', version: '1.1.0' }),
      node({ fingerprint: 'mldsa65:a', meshName: 'alpha' }),
    )
    const old = new FakeLink()
    t.links.set('mldsa65:old', old as unknown as Link)
    await t.mesh.linkUp('mldsa65:old', old as unknown as Link)
    await t.mesh.linkUp('mldsa65:old', old as unknown as Link)
    assert.deepEqual(
      t.logged.filter((line) => line.includes('without the cluster mesh')),
      ['node old runs Mason 1.1.0 without the cluster mesh'],
    )
    assert.deepEqual(
      t.mesh.peers().map((peer) => peer.name),
      ['main', 'alpha'],
    )
    // A new link logs again; one that answers joins the lists.
    const again = new FakeLink()
    await t.mesh.linkUp('mldsa65:old', again as unknown as Link)
    assert.equal(
      t.logged.filter((line) => line.includes('without the cluster mesh'))
        .length,
      2,
    )
    const upgraded = new FakeLink(() => ({ publicKey: key, port: 9330 }))
    t.links.set('mldsa65:old', upgraded as unknown as Link)
    await t.mesh.linkUp('mldsa65:old', upgraded as unknown as Link)
    assert.deepEqual(
      t.mesh.peers().map((peer) => peer.name),
      ['main', 'old', 'alpha'],
    )
    // Any other failure is logged, and a closed link's is not.
    const broken = new FakeLink(() => {
      throw new Error('timed out')
    })
    await t.mesh.linkUp('mldsa65:a', broken as unknown as Link)
    assert(
      t.logged.includes(
        'mesh: node alpha did not give its mesh key: timed out',
      ),
    )
    broken.closed = true
    const count = t.logged.length
    await t.mesh.linkUp('mldsa65:a', broken as unknown as Link)
    assert.equal(t.logged.length, count)
  })

  it('pushes the whole list to every connected member once per change (a new member, a host, port or version change), and nothing when nothing changed', async () => {
    const t = await meshOn()
    const links = new Map<string, FakeLink>()
    for (const [fingerprint, meshName] of [
      ['mldsa65:a', 'alpha'],
      ['mldsa65:b', 'bravo'],
    ] as const) {
      t.nodes.push(node({ fingerprint, meshName, meshPort: 9330 }))
      const link = new FakeLink(() => ({
        publicKey: spkiBase64(newEcKey().privateKey),
        port: 9330,
      }))
      links.set(fingerprint, link)
      t.links.set(fingerprint, link as unknown as Link)
      await t.mesh.linkUp(fingerprint, link as unknown as Link)
    }
    t.mesh.pushAll()
    const counts = (): number[] =>
      [...links.values()].map((link) => link.events.length)
    const before = counts()
    t.mesh.pushAll()
    assert.deepEqual(counts(), before, 'no change, no push')
    for (const change of [
      (): void => {
        t.nodes.push(node({ fingerprint: 'mldsa65:c', meshName: 'charlie' }))
      },
      (): void => {
        t.nodes[0]!.host = '192.0.2.99'
      },
      (): void => {
        t.nodes[0]!.meshPort = 9331
      },
      (): void => {
        t.nodes[0]!.version = '1.3.0'
      },
    ]) {
      const was = counts()
      change()
      t.mesh.schedulePush()
      t.mesh.schedulePush()
      await wait(PUSH_DEBOUNCE_MS + 100)
      assert.deepEqual(
        counts(),
        was.map((n) => n + 1),
      )
    }
    const bravo = links.get('mldsa65:b')!.last()!
    assert.deepEqual(
      bravo.peers.find((peer) => peer.name === 'alpha'),
      {
        name: 'alpha',
        addr: 'https://192.0.2.99:9331',
        version: '1.3.0',
        via: 'direct',
      },
    )
    assert(bravo.peers.some((peer) => peer.name === 'charlie'))
    t.mesh.stop()
  })

  it('a renewal goes to its holder only, and the master’s own to its in-process member; a restarted master takes back the certificates members hold', async () => {
    const dataDir = root('mesh-own-')
    const t = await meshOn({ grace: 1, dataDir })
    const own: MeshUpdate[] = []
    const ownKeyCert: { pem?: string } = {}
    t.mesh.attachLocal({
      apply: (update): void => {
        own.push(update)
        ownKeyCert.pem = update.certificate
      },
      certificate: (): string | undefined => ownKeyCert.pem,
      listing: async () => undefined,
    })
    const links = new Map<string, FakeLink>()
    for (const [fingerprint, meshName] of [
      ['mldsa65:a', 'alpha'],
      ['mldsa65:b', 'bravo'],
    ] as const) {
      t.nodes.push(node({ fingerprint, meshName }))
      const key = spkiBase64(newEcKey().privateKey)
      const link = new FakeLink(() => ({ publicKey: key, port: 9330 }))
      links.set(fingerprint, link)
      t.links.set(fingerprint, link as unknown as Link)
      await t.mesh.linkUp(fingerprint, link as unknown as Link)
    }
    t.mesh.check()
    assert.equal(own.length, 1)
    assert.equal(own[0]!.name, 'main')
    const alpha = links.get('mldsa65:a')!
    const bravo = links.get('mldsa65:b')!
    const [a0, b0] = [alpha.events.length, bravo.events.length]
    t.mesh.check()
    assert.deepEqual([alpha.events.length, bravo.events.length], [a0, b0])
    // Past half its life alpha's is renewed and sent to alpha alone.
    t.database.db
      .prepare(
        'UPDATE mesh_certificates SET not_after=? WHERE node_fingerprint=?',
      )
      .run(t.clock.now + 20 * MINUTE, 'mldsa65:a')
    t.mesh.check()
    assert.equal(alpha.events.length, a0 + 1)
    assert.equal(bravo.events.length, b0)
    // The master restarts: issued certificates are in memory only, so a
    // new ClusterMesh takes back those its members hold.
    const serial = t.mesh.latest('mldsa65:b')!.serial
    const held = bravo.last()!.certificate
    const ownSerial = t.mesh.latest('mldsa65:mastermaster')!.serial
    const restarted = new ClusterMesh({
      master: t.database,
      registry: {
        list: () => t.nodes,
        get: (fingerprint: string) =>
          t.nodes.find((entry) => entry.fingerprint === fingerprint),
        link: (fingerprint: string) => t.links.get(fingerprint),
      } as unknown as NodeRegistry,
      ca: t.ca,
      fingerprint: 'mldsa65:mastermaster',
      graceHours: (): number => 1,
      dataDir,
      log: (): void => undefined,
    })
    restarted.attachLocal({
      apply: (): void => undefined,
      certificate: (): string | undefined => ownKeyCert.pem,
      listing: async () => undefined,
    })
    const relinked = new FakeLink(() => ({
      publicKey: t.mesh.latest('mldsa65:b')!.public_key,
      port: 9330,
      certificate: held,
    }))
    t.links.set('mldsa65:b', relinked as unknown as Link)
    await restarted.linkUp('mldsa65:b', relinked as unknown as Link)
    assert.equal(restarted.latest('mldsa65:b')!.serial, serial)
    assert.equal(relinked.last()!.certificate, held)
    restarted.check()
    assert.equal(restarted.latest('mldsa65:mastermaster')!.serial, ownSerial)
    // A certificate that is not the newest, or not a certificate, is not taken back.
    const stranger = new FakeLink(() => ({
      publicKey: t.mesh.latest('mldsa65:a')!.public_key,
      port: 9330,
      certificate: 'not a certificate',
    }))
    const before = restarted.latest('mldsa65:a')!.serial
    t.links.set('mldsa65:a', stranger as unknown as Link)
    await restarted.linkUp('mldsa65:a', stranger as unknown as Link)
    assert.notEqual(restarted.latest('mldsa65:a')!.serial, before)
  })

  it('rename: the preview lists each @<from> id with its @<to> id and the live leases, and changes nothing; confirmed, the name, the revocation and the audit row are one transaction, and a new certificate follows', async () => {
    const t = await meshOn()
    const key = spkiBase64(newEcKey().privateKey)
    t.nodes.push(
      node({ fingerprint: 'mldsa65:a', meshName: 'alpha' }),
      node({ fingerprint: 'mldsa65:b', meshName: 'bravo' }),
    )
    // The rows the names are checked against.
    for (const [fingerprint, meshName] of [
      ['mldsa65:a', 'alpha'],
      ['mldsa65:b', 'bravo'],
    ] as const)
      t.database.db
        .prepare(
          "INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,version,labels,mesh_name) VALUES(?,'','','worker','192.0.2.5',9310,'node',0,'1.2.2','[]',?)",
        )
        .run(fingerprint, meshName)
    const own: MeshUpdate[] = []
    let listing:
      | {
          devices: string[]
          leases: string[]
          linked: string[]
          unreachable: string[]
        }
      | undefined = {
      devices: ['bravo-1@bravo', 'bravo-2@bravo', 'alpha-1@alpha'],
      leases: ['bravo-1@bravo', 'alpha-1@alpha'],
      linked: ['alpha', 'bravo'],
      unreachable: [],
    }
    t.mesh.attachLocal({
      apply: (update): void => {
        own.push(update)
      },
      certificate: (): undefined => undefined,
      listing: async () => listing,
    })
    const link = new FakeLink(() => ({ publicKey: key, port: 9330 }))
    t.links.set('mldsa65:b', link as unknown as Link)
    await t.mesh.linkUp('mldsa65:b', link as unknown as Link)
    const old = t.mesh.latest('mldsa65:b')!.serial
    const admin = { role: 'admin', label: 'paul' } as never
    const preview = await t.mesh.rename(admin, 'mldsa65:b', 'bravo-two', false)
    assert.deepEqual(preview, {
      fingerprint: 'mldsa65:b',
      from: 'bravo',
      to: 'bravo-two',
      devices: [
        { from: 'bravo-1@bravo', to: 'bravo-1@bravo-two' },
        { from: 'bravo-2@bravo', to: 'bravo-2@bravo-two' },
      ],
      devicesListed: true,
      leases: 1,
    })
    assert.equal(t.nodes[1]!.meshName, 'bravo')
    assert.equal(t.mesh.latest('mldsa65:b')!.serial, old)
    // bravo's control link is up but the master's engine has no mesh link
    // to it (still dialing, or dropped and named unreachable): its devices
    // are not in the listing, so they are not listed, whatever it holds.
    const unlisted = async (): Promise<unknown> => {
      const p = await t.mesh.rename(admin, 'mldsa65:b', 'bravo-two', false)
      return { devicesListed: p.devicesListed, devices: p.devices }
    }
    const linkedListing = listing
    listing = {
      devices: ['alpha-1@alpha'],
      leases: ['alpha-1@alpha'],
      linked: ['alpha'],
      unreachable: [],
    }
    assert.deepEqual(await unlisted(), { devicesListed: false, devices: [] })
    listing = {
      ...listing,
      linked: ['alpha', 'bravo'],
      unreachable: ['bravo'],
    }
    assert.deepEqual(await unlisted(), { devicesListed: false, devices: [] })
    listing = linkedListing
    // Not linked: the ids are not listed.
    t.links.delete('mldsa65:a')
    assert.equal(
      (await t.mesh.rename(admin, 'mldsa65:a', 'alpha-two', false))
        .devicesListed,
      false,
    )
    // Refusals.
    for (const [fingerprint, name, why, status] of [
      ['mldsa65:b', 'Bravo!', 'A mesh name is 1–32 of a-z, 0-9 and -', 400],
      ['mldsa65:b', 'bravo', 'bravo is already named bravo', 400],
      ['mldsa65:b', 'alpha', 'The mesh name alpha is taken by mldsa65:a', 409],
      [
        'mldsa65:b',
        'main',
        'The mesh name main is taken by mldsa65:mastermaster',
        409,
      ],
      [
        'mldsa65:b',
        'master',
        'The mesh name master is taken by mldsa65:mastermaster',
        409,
      ],
      ['mldsa65:nobody', 'x', 'No such node', 404],
    ] as const)
      await assert.rejects(
        t.mesh.rename(admin, fingerprint, name, true),
        (error: unknown) =>
          error instanceof MeshRefusal &&
          error.message === why &&
          error.status === status,
      )
    t.nodes.push(node({ fingerprint: 'mldsa65:new', meshName: null }))
    await assert.rejects(
      t.mesh.rename(admin, 'mldsa65:new', 'x', true),
      /has no mesh name yet/,
    )
    // Confirmed.
    const confirmed = await t.mesh.rename(admin, 'mldsa65:b', 'bravo-two', true)
    assert.equal(confirmed.renamed, true)
    assert.equal(t.nodes[1]!.meshName, 'bravo-two')
    const revoked = t.database.db
      .prepare('SELECT revoked_at FROM mesh_certificates WHERE serial=?')
      .get(old) as { revoked_at: number | null }
    assert.equal(revoked.revoked_at, t.clock.now)
    assert.deepEqual(
      t.database.db
        .prepare(
          "SELECT action,target,via FROM audit WHERE action='node.meshName'",
        )
        .all()
        .map((row) => ({ ...row })),
      [
        {
          action: 'node.meshName',
          target: 'mldsa65:b bravo → bravo-two',
          via: 'paul',
        },
      ],
    )
    // A new certificate for the new name, asked at once; the old serial revoked in it.
    const update = link.last()!
    assert.equal(update.name, 'bravo-two')
    assert.notEqual(t.mesh.latest('mldsa65:b')!.serial, old)
    assert.deepEqual(update.revoked, [old])
    // The master's own rename changes mesh_ca.master_name and its own update.
    listing = undefined
    const master = await t.mesh.rename(
      admin,
      'mldsa65:mastermaster',
      'hq',
      true,
    )
    assert.equal(master.from, 'main')
    assert.equal(master.devicesListed, false)
    assert.equal(t.ca.row()!.masterName, 'hq')
    await wait(PUSH_DEBOUNCE_MS + 100)
    assert.equal(own.at(-1)!.name, 'hq')
    t.mesh.stop()
  })
})

describe('The cluster mesh pushed over the links of a running cluster', function () {
  this.timeout(120_000)
  let c: Cluster
  /** What the in-process co-worker's link was asked and sent. */
  const coWorker = { asked: 0, updates: 0 }
  const base = nodeName(hostname())
  before(async () => {
    c = await cluster(root('mesh-push-'), {
      coWorker: true,
      master: {
        nodeMethods: {
          requests: {
            'mesh.key': (): never => {
              coWorker.asked++
              throw new Error('the co-worker is never asked')
            },
          },
          events: {
            'mesh.update': (): void => {
              coWorker.updates++
            },
          },
          streams: {},
        },
      },
      workers: [{ name: 'w1' }, { name: 'w2' }],
    })
  })
  after(async () => {
    await c?.close()
  })
  const master = (): NonNullable<typeof c.master.master> => c.master.master!
  const meshNameOf = (name: string): string =>
    master().registry.get(c.fingerprint(name))!.meshName!
  const peersOf = (node: RunningNode): string[] =>
    (node.mesh.saved()?.peers ?? []).map((peer) => peer.name).sort()

  it('every member gets its update on link up: its name, the CA, its certificate and every other member', async () => {
    for (const name of ['w1', 'w2']) {
      const worker = c.workers.get(name)!
      await c.until(
        () =>
          worker.mesh.saved()?.peers.length === 2 &&
          worker.mesh.saved()?.name === meshNameOf(name),
        10_000,
        `${name}'s update`,
      )
      const update = worker.mesh.saved()!
      assert.equal(update.ca, master().meshCa.row()!.certificate)
      assert.equal(
        verifyMeshLeaf(update.ca, update.certificate, update.name),
        undefined,
      )
      assert.deepEqual(
        peersOf(worker),
        [base, meshNameOf(name === 'w1' ? 'w2' : 'w1')].sort(),
      )
      // Its port, from its mesh key's answer.
      assert.equal(
        master().registry.get(c.fingerprint(name))!.meshPort,
        defaultPorts.mesh,
      )
    }
    // The master's own engine's member got the master's update in process.
    await c.until(() => c.master.mesh.saved()?.name === base, 5000, 'own')
    assert.equal(c.master.mesh.saved()!.peers.length, 2)
  })

  it('pairing a node pushes the new list to every member, and removing it revokes its serials in the same transaction and pushes them', async () => {
    const w3 = await c.startWorker({ name: 'w3' })
    const name = meshNameOf('w3')
    for (const other of ['w1', 'w2'])
      await c.until(
        () => peersOf(c.workers.get(other)!).includes(name),
        5000,
        `${other} told of w3`,
      )
    await c.until(() => w3.mesh.saved() != null, 5000, 'w3 certified')
    const fingerprint = c.fingerprint('w3')
    const serials = (
      master()
        .database.db.prepare(
          'SELECT serial FROM mesh_certificates WHERE node_fingerprint=?',
        )
        .all(fingerprint) as Array<{ serial: string }>
    ).map((row) => row.serial)
    assert(serials.length > 0)
    // Removed: the same transaction marks it removed and revokes its serials.
    let seen: unknown
    const db = master().database.db
    const check = (): void => {
      seen = db
        .prepare(
          'SELECT n.removed, (SELECT count(*) FROM mesh_certificates WHERE node_fingerprint=n.fingerprint AND revoked_at IS NULL) AS live FROM nodes n WHERE fingerprint=?',
        )
        .get(fingerprint)
    }
    master().registry.once('edited', check)
    const removed = await c.api('DELETE', `/api/v2/nodes/${fingerprint}`)
    assert.equal(removed.status, 200, removed.text)
    assert.deepEqual({ ...(seen as object) }, { removed: 1, live: 0 })
    for (const other of ['w1', 'w2']) {
      const worker = c.workers.get(other)!
      await c.until(
        () =>
          !peersOf(worker).includes(name) &&
          serials.every((serial) =>
            worker.mesh.saved()!.revoked.includes(serial),
          ),
        5000,
        `${other} told of the removal`,
      )
    }
    // The removed node clears its mesh.
    await c.until(
      () => !existsSync(path.join(w3.dir, 'mesh')),
      5000,
      'w3 cleared',
    )
    assert.equal(w3.mesh.saved(), undefined)
    await c.stopWorker('w3')
  })

  it('in-process co-worker: its link up asks no mesh.key and sends no mesh.update; removing it revokes nothing and pushes nothing, and the workers keep the master in their lists', async () => {
    assert.equal(coWorker.asked, 0)
    assert.equal(coWorker.updates, 0)
    const own = master().identity.fingerprint
    const live = (): number =>
      (
        master()
          .database.db.prepare(
            'SELECT count(*) AS n FROM mesh_certificates WHERE node_fingerprint=? AND revoked_at IS NULL',
          )
          .get(own) as { n: number }
      ).n
    assert(live() > 0)
    const w1 = c.workers.get('w1')!
    // Settled: w2's address arrives with its mesh key's answer, in a later push.
    await c.until(
      () =>
        peersOf(w1).length === 2 &&
        (w1.mesh.saved()?.peers ?? []).every(
          (peer) => peer.name === base || peer.addr !== '',
        ),
      10_000,
      'w1 told of every member and its address',
    )
    const before = JSON.stringify(w1.mesh.saved())
    // The Nodes page cannot remove the master's own worker; the control
    // socket can.
    const refused = await c.api('DELETE', `/api/v2/nodes/${own}`)
    assert.equal(refused.status, 409, refused.text)
    await controlRequest(c.master.dir, 'nodes.remove', { fingerprint: own })
    await wait(PUSH_DEBOUNCE_MS + 300)
    assert(live() > 0)
    assert.equal(JSON.stringify(w1.mesh.saved()), before)
    assert(peersOf(w1).includes(base))
    // Linked again at the master's restart, then removed by the control socket.
    await c.restartMaster()
    await controlRequest(c.master.dir, 'nodes.remove', { fingerprint: own })
    await wait(PUSH_DEBOUNCE_MS + 300)
    assert(live() > 0)
    assert(peersOf(w1).includes(base))
    assert.equal(coWorker.asked, 0)
    assert.equal(coWorker.updates, 0)
  })

  it('rename through the API and the control socket: a preview, the refusals, and a confirmed rename the node runs under', async () => {
    const w2 = c.fingerprint('w2')
    const from = meshNameOf('w2')
    // An administrator's: a manager is refused, naming hosts.change.
    const manager = master().keys.create(localOperator, {
      role: 'manager',
      name: 'a manager',
    }).token
    const refused = await c.api(
      'POST',
      `/api/v2/nodes/${w2}/mesh-name`,
      { meshName: 'bravo' },
      manager,
    )
    assert.equal(refused.status, 403)
    assert.match(refused.text, /hosts\.change/)
    const preview = await c.api('POST', `/api/v2/nodes/${w2}/mesh-name`, {
      meshName: 'bravo',
    })
    assert.equal(preview.status, 200, preview.text)
    assert.deepEqual(
      { ...(preview.json as object), devices: [] },
      {
        fingerprint: w2,
        from,
        to: 'bravo',
        devices: [],
        devicesListed: false,
        leases: 0,
      },
    )
    assert.equal(meshNameOf('w2'), from)
    for (const [body, status, text] of [
      [{ meshName: 'Bravo' }, 400, 'A mesh name is 1–32 of a-z, 0-9 and -'],
      [{ meshName: from }, 400, `${from} is already named ${from}`],
      [
        { meshName: meshNameOf('w1') },
        409,
        `The mesh name ${meshNameOf('w1')} is taken by ${c.fingerprint('w1')}`,
      ],
    ] as const) {
      const answer = await c.api('POST', `/api/v2/nodes/${w2}/mesh-name`, {
        ...body,
        confirm: true,
      })
      assert.equal(answer.status, status, answer.text)
      assert.deepEqual(answer.json, { error: text })
    }
    const unknown = await c.api(
      'POST',
      '/api/v2/nodes/mldsa65:nobody/mesh-name',
      {
        meshName: 'x',
      },
    )
    assert.equal(unknown.status, 404)
    // The control socket finds the member by mesh name, fingerprint or
    // master, never by nodes.name, even when it equals a mesh name.
    await master().registry.assign(c.fingerprint('w1'), { name: from })
    await assert.rejects(
      controlRequest(c.master.dir, 'nodes.meshName', {
        node: 'w1',
        meshName: 'x',
      }),
      /No member has the mesh name or fingerprint w1/,
    )
    const byName = (await controlRequest(c.master.dir, 'nodes.meshName', {
      node: from,
      meshName: 'bravo',
    })) as MeshRenamePreview
    assert.equal(byName.fingerprint, w2)
    const byMaster = (await controlRequest(c.master.dir, 'nodes.meshName', {
      node: 'master',
      meshName: 'hq',
    })) as MeshRenamePreview
    assert.equal(byMaster.from, base)
    // Confirmed: the node gets a certificate for its new name.
    const confirmed = await c.api('POST', `/api/v2/nodes/${w2}/mesh-name`, {
      meshName: 'bravo',
      confirm: true,
    })
    assert.equal(confirmed.status, 200, confirmed.text)
    assert.equal((confirmed.json as MeshRenamePreview).renamed, true)
    assert.equal(meshNameOf('w2'), 'bravo')
    await c.until(
      () => c.workers.get('w2')!.mesh.saved()?.name === 'bravo',
      5000,
      'w2 renamed',
    )
    await c.until(
      () => peersOf(c.workers.get('w1')!).includes('bravo'),
      5000,
      'w1 told',
    )
    const audit = master()
      .database.db.prepare(
        "SELECT target FROM audit WHERE action='node.meshName'",
      )
      .all() as Array<{ target: string }>
    assert.deepEqual(
      audit.map((row) => row.target),
      [`${w2} ${from} → bravo`],
    )
    // By fingerprint over the control socket, confirmed.
    const back = (await controlRequest(c.master.dir, 'nodes.meshName', {
      node: w2,
      meshName: from,
      confirm: true,
    })) as MeshRenamePreview
    assert.equal(back.renamed, true)
    await c.until(
      () => c.workers.get('w2')!.mesh.saved()?.name === from,
      5000,
      'w2 renamed back',
    )
  })
})
