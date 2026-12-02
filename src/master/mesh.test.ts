import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { mkdtempSync, realpathSync } from 'node:fs'
import { hostname } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'mocha'
import { controlRequest } from '../node/control.js'
import { cutMeshName, MESH_NAME_MAX, nodeName } from '../node/engine.js'
import { newEcKey, spkiBase64, verifyMeshLeaf } from '../node/x509.js'
import type { MeshStatus } from '../shared/api/mesh.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { version } from '../version.js'
import { Backups } from './backup.js'
import { MasterDatabase } from './database.js'
import {
  BACKDATE_MS,
  ClusterMesh,
  meshCompatible,
  PRUNE_AFTER_MS,
  RENEW_CHECK_MINUTES,
} from './mesh.js'
import { MeshCa } from './meshCa.js'
import {
  freeMeshName,
  IN_PROCESS,
  isMeshName,
  MASTER_MESH,
  meshMember,
  meshNameTaken,
  type NodeRecord,
  type NodeRegistry,
} from './nodes.js'

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))
const HOUR = 3_600_000
const MINUTE = 60_000

/** A master database with a CA, a ClusterMesh over a fake registry, and a fake clock. */
async function meshOn(options: { grace?: number } = {}): Promise<{
  database: MasterDatabase
  ca: MeshCa
  mesh: ClusterMesh
  clock: { now: number }
  grace: { hours: number }
  nodes: NodeRecord[]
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
  const mesh = new ClusterMesh({
    master: database,
    registry: { list: () => nodes } as unknown as NodeRegistry,
    ca,
    fingerprint: 'mldsa65:mastermaster',
    graceHours: (): number => grace.hours,
    log: (line): void => {
      logged.push(line)
    },
  })
  return { database, ca, mesh, clock, grace, nodes, logged }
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
    // The master's own certificate is issued in process, from its mesh key.
    assert.equal(status.members[0]!.meshReady, true)
    assert.equal(status.members[1]!.meshReady, false)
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
    // A migrated master: its row's name NULL (as migration 38 leaves it), the master restarts.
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
    assert.equal(w1.meshPort, null)
  })
})
