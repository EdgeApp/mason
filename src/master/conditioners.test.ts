import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { after, afterEach, before, beforeEach, describe, it } from 'mocha'
import { conditionerRequest } from '../conditioner/client.js'
import { certificateHash, createCertificate } from '../node/certificate.js'
import { FakeConditioner, fakeConditioner } from '../test/fakeConditioner.js'
import {
  allowConditionerList,
  conditionerAddress,
  ConditionerRefusal,
  ConditionerRegistry,
  failureOf,
  pairedAnswer,
  parseConditionerAddress,
} from './conditioners.js'
import { MasterDatabase } from './database.js'
import { localOperator, type Actor } from './roles.js'

const MASTER = 'mldsa65:master-under-test'
const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const vectors = JSON.parse(
  readFileSync(
    path.join(repoRoot, 'udm-conditioner/tests/vectors.json'),
    'utf8',
  ),
) as {
  pairing: { rootKey: string }
  nodeKeys: Array<{ keyId: string; key: string }>
}

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

/** A refusal with this status whose message matches. */
const refused =
  (status: number, message: RegExp) =>
  (error: unknown): boolean => {
    assert(error instanceof ConditionerRefusal, String(error))
    assert.equal(error.status, status, error.message)
    assert.match(error.message, message)
    return true
  }

const until = async (check: () => boolean, label: string): Promise<void> => {
  const deadline = Date.now() + 10_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface Rig {
  database: MasterDatabase
  registry: ConditionerRegistry
  logs: string[]
  repushed: string[][]
  edits: () => number
  /** Settles once the test lets the repushes answer; already settled unless `holdRepush`. */
  repushDone: { promise: Promise<void>; resolve: () => void }
}

function rig(
  options: {
    pollMs?: number
    holdRepush?: boolean
    shapedOn?: (id: number) => string[]
  } = {},
): Rig {
  const { holdRepush, ...registryOptions } = options
  const database = new MasterDatabase(
    new DatabaseSync(path.join(root('conditioners-'), 'master.sqlite')),
  )
  const logs: string[] = []
  const repushed: string[][] = []
  let resolve = (): void => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  if (holdRepush !== true) resolve()
  let edits = 0
  database.edits.add(() => edits++)
  const registry = new ConditionerRegistry({
    database,
    masterId: MASTER,
    repush: async (fingerprints): Promise<void> => {
      repushed.push(fingerprints)
      await promise
    },
    log: (line): void => {
      logs.push(line)
    },
    ...registryOptions,
  })
  database.edits.add(() => registry.syncChanged())
  return {
    database,
    registry,
    logs,
    repushed,
    edits: () => edits,
    repushDone: { promise, resolve },
  }
}

/** A paired node with a device whose shaping is `shaping`. */
function share(
  database: MasterDatabase,
  node: string,
  device: string,
  shaping: unknown,
  removed = 0,
): void {
  database.db
    .prepare(
      `INSERT INTO nodes(fingerprint,public_key,certificate_hash,role,host,port,name,added_at,removed)
       VALUES(?,'pk','ch','worker','127.0.0.1',1,?,0,?) ON CONFLICT(fingerprint) DO NOTHING`,
    )
    .run(node, node.replace(/^fp-/, ''), removed)
  database.db
    .prepare(
      'INSERT INTO node_devices(node,device,shaping,created_at,updated_at) VALUES(?,?,?,0,0)',
    )
    .run(node, device, shaping == null ? null : JSON.stringify(shaping))
}

// A stopped gateway: a new connection is refused, or (on Linux) the pooled
// keep-alive connection to it is found closed.
const GONE = 'ECONN(REFUSED|RESET)|other side closed'

describe('ConditionerRegistry', function () {
  this.timeout(30_000)
  let fake: FakeConditioner
  let r: Rig
  beforeEach(async () => {
    fake = await fakeConditioner()
    r = rig()
  })
  afterEach(async () => {
    await r.registry.stop()
    await fake.stop()
    r.database.db.close()
  })

  it('pairs over the pinned self-signed certificate, stores the root key and sends an empty key list', async () => {
    const view = await r.registry.pair(localOperator, fake.address, fake.key)
    assert.equal(fake.pairedTo, MASTER)
    assert.deepEqual(
      { ...view, addedAt: 0, lastSeen: 0 },
      {
        id: 1,
        name: 'UDM 127.0.0.1',
        host: '127.0.0.1',
        port: Number(fake.address.split(':')[1]),
        certHash: fake.certHash,
        version: '2.0.0',
        interfaces: fake.interfaces,
        activeCount: null,
        maxSlots: null,
        addedAt: 0,
        lastSeen: 0,
        lastError: null,
      },
    )
    const row = r.database.db
      .prepare('SELECT root_key FROM conditioners WHERE id=1')
      .get() as { root_key: string }
    assert.equal(row.root_key, fake.rootKey!.toString('base64url'))
    assert.deepEqual(fake.keyPuts, [[]])
    assert.deepEqual(
      fake.requests.map((q) => `${q.method} ${q.path} ${q.keyId ?? '-'}`),
      ['POST /v1/pair -', 'PUT /v1/keys master'],
    )
    // The pairing is a settings edit, audited.
    assert.equal(r.edits(), 1)
    assert.equal(
      (
        r.database.db
          .prepare("SELECT target FROM audit WHERE action='conditioner.pair'")
          .get() as { target: string }
      ).target,
      '1',
    )
    assert.deepEqual(pairedAnswer(view), {
      kind: 'udm-conditioner',
      conditioner: {
        id: 1,
        name: 'UDM 127.0.0.1',
        host: '127.0.0.1',
        port: view.port,
        certHash: fake.certHash,
        version: '2.0.0',
      },
    })
    assert.deepEqual(r.registry.list(), [r.registry.get(1)])
  })

  it('refuses a pin mismatch before any request is sent', async () => {
    const other = certificateHash(createCertificate(['127.0.0.1']).cert)
    const key = fake.key.replace(fake.certHash, other)
    await assert.rejects(
      r.registry.pair(localOperator, fake.address, key),
      refused(502, /does not match the pairing key/),
    )
    assert.deepEqual(fake.requests, [])
    assert.equal(fake.paired, false)
    assert.deepEqual(r.registry.list(), [])
  })

  it('stores nothing on a bad proof', async () => {
    fake.badProof = true
    await assert.rejects(
      r.registry.pair(localOperator, fake.address, fake.key),
      refused(502, /proof does not match/),
    )
    assert.deepEqual(r.registry.list(), [])
    assert.equal(r.edits(), 0)
  })

  it('answers an already paired gateway with the --new-key advice, and a spent key with 400', async () => {
    const key = fake.key
    await r.registry.pair(localOperator, fake.address, key)
    await assert.rejects(
      r.registry.pair(localOperator, fake.address, key),
      refused(
        409,
        /already paired; run `mason-udm-conditioner --new-key` on the gateway/,
      ),
    )
    fake.newKey()
    await assert.rejects(
      r.registry.pair(localOperator, fake.address, key),
      refused(400, /refused the pairing key/),
    )
    assert.equal(r.registry.list().length, 1)
  })

  it('refuses a malformed key naming its format, and an address without a port', async () => {
    await assert.rejects(
      r.registry.pair(localOperator, fake.address, 'masonudm1:short.key'),
      /masonudm1:<certHash>\.<secret>/,
    )
    await assert.rejects(
      r.registry.pair(localOperator, '127.0.0.1', fake.key),
      refused(400, /host:port, like 10\.10\.7\.1:10443/),
    )
    assert.deepEqual(fake.requests, [])
  })

  it('answers a re-pair only once the nodes that use it have their new keys', async () => {
    const held = rig({ holdRepush: true })
    try {
      await held.registry.pair(localOperator, fake.address, fake.key)
      share(held.database, 'fp-a', 'pixel', { conditioner: 1 })
      await fake.stop()
      const port = Number(fake.address.split(':')[1])
      fake = await fakeConditioner({ port })
      let answered = false
      const pairing = held.registry
        .pair(localOperator, fake.address, fake.key)
        .then((view) => {
          answered = true
          return view
        })
      for (let i = 0; i < 50 && held.repushed.length === 0; i++)
        await new Promise((done) => setTimeout(done, 10))
      assert.deepEqual(held.repushed, [['fp-a']])
      // The re-paired gateway has its key list before the nodes are pushed.
      assert.deepEqual(fake.keyPuts, [['fp-a']])
      await new Promise((done) => setTimeout(done, 50))
      assert.equal(answered, false, 'answered before the node had its key')
      held.repushDone.resolve()
      assert.equal((await pairing).id, 1)
    } finally {
      await held.registry.stop()
      held.database.db.close()
    }
  })

  it('re-pairs the same host:port in place, keeping its id and name, and pushes the nodes that use it', async () => {
    await r.registry.pair(localOperator, fake.address, fake.key)
    r.registry.rename(localOperator, 1, 'VM gateway')
    share(r.database, 'fp-a', 'pixel', { conditioner: 1 })
    const before = r.database.db
      .prepare('SELECT root_key,cert_hash FROM conditioners WHERE id=1')
      .get() as { root_key: string; cert_hash: string }
    // The gateway is reinstalled: a new certificate and key at the same address.
    await fake.stop()
    const port = Number(fake.address.split(':')[1])
    fake = await fakeConditioner({ port })
    const view = await r.registry.pair(localOperator, fake.address, fake.key)
    assert.equal(view.id, 1)
    assert.equal(view.name, 'VM gateway')
    assert.equal(view.certHash, fake.certHash)
    const now = r.database.db
      .prepare('SELECT root_key,cert_hash FROM conditioners WHERE id=1')
      .get() as { root_key: string; cert_hash: string }
    assert.notEqual(now.root_key, before.root_key)
    assert.notEqual(now.cert_hash, before.cert_hash)
    assert.deepEqual(r.repushed, [['fp-a']])
    assert.deepEqual(fake.keyPuts, [['fp-a']])
    assert.equal(r.registry.list().length, 1)
    // A gateway at another address is another conditioner.
    const second = await fakeConditioner()
    try {
      assert.equal(
        (await r.registry.pair(localOperator, second.address, second.key)).id,
        2,
      )
    } finally {
      await second.stop()
    }
  })

  it('renames, checking the name, and finds a conditioner by id or its one name', async () => {
    await r.registry.pair(localOperator, fake.address, fake.key)
    const edits = r.edits()
    assert.equal(r.registry.rename(localOperator, 1, 'Lab').name, 'Lab')
    assert.equal(r.edits(), edits + 1)
    for (const name of ['', '   ', 'x'.repeat(129), 'a\nb', 7])
      assert.throws(
        () => r.registry.rename(localOperator, 1, name),
        refused(400, /1–128 characters/),
      )
    assert.throws(
      () => r.registry.rename(localOperator, 9, 'x'),
      refused(404, /No conditioner 9/),
    )
    assert.equal(r.registry.find('1').name, 'Lab')
    assert.equal(r.registry.find('Lab').id, 1)
    assert.throws(() => r.registry.find('Nobody'), refused(404, /Nobody/))
    r.database.db.exec(
      "INSERT INTO conditioners(name,host,port,cert_hash,root_key,added_at) VALUES('Lab','127.0.0.1',1,'h','k',0)",
    )
    assert.throws(
      () => r.registry.find('Lab'),
      refused(409, /2 conditioners are named Lab; name one by its id/),
    )
  })

  it('refuses to remove a conditioner devices use, naming them, then unpairs it and marks it removed', async () => {
    await r.registry.pair(localOperator, fake.address, fake.key)
    share(r.database, 'fp-kefir', 'pixel', { conditioner: 1 })
    share(r.database, 'fp-kefir', 'iphone', { conditioner: 1 })
    share(r.database, 'fp-kefir', 'tv', {
      setTrafficShape: { method: 'POST', url: 'http://x' },
    })
    await assert.rejects(
      r.registry.remove(localOperator, 1),
      refused(
        409,
        /^conditioner UDM 127\.0\.0\.1 is used by 2 devices: kefir\/iphone, kefir\/pixel; set their traffic shaping to something else first$/,
      ),
    )
    assert.equal(fake.paired, true)
    r.database.db.exec("DELETE FROM node_devices WHERE device='iphone'")
    await assert.rejects(
      r.registry.remove(localOperator, 1),
      refused(409, /is used by 1 device: kefir\/pixel;/),
    )
    r.database.db.exec("DELETE FROM node_devices WHERE device='pixel'")
    const edits = r.edits()
    await r.registry.remove(localOperator, 1)
    assert.equal(fake.paired, false)
    assert.equal(r.edits(), edits + 1)
    assert.deepEqual(r.registry.list(), [])
    assert.equal(r.registry.get(1), undefined)
    await assert.rejects(
      r.registry.remove(localOperator, 1),
      refused(404, /No conditioner 1/),
    )
  })

  it('refuses to remove a conditioner a node still has addresses shaped on, naming the node', async () => {
    const shaped = new Map<number, string[]>()
    const s = rig({ shapedOn: (id) => shaped.get(id) ?? [] })
    try {
      await s.registry.pair(localOperator, fake.address, fake.key)
      // kefir's pixel was set to None mid-lease; its relay still has it shaped.
      share(s.database, 'fp-kefir', 'pixel', null)
      shaped.set(1, ['fp-kefir', MASTER])
      await assert.rejects(
        s.registry.remove(localOperator, 1),
        refused(
          409,
          /^conditioner UDM 127\.0\.0\.1 still has phones shaped by 2 nodes: kefir, this master; remove it once their leases end$/,
        ),
      )
      assert.equal(fake.paired, true)
      shaped.set(1, ['fp-kefir'])
      await assert.rejects(
        s.registry.remove(localOperator, 1),
        refused(409, /shaped by 1 node: kefir;/),
      )
      assert.equal(fake.paired, true)
      // The lease ended and the relay cleared the shape.
      shaped.clear()
      await s.registry.remove(localOperator, 1)
      assert.equal(fake.paired, false)
    } finally {
      await s.registry.stop()
      s.database.db.close()
    }
  })

  it('marks a conditioner removed even when the gateway is unreachable', async () => {
    await r.registry.pair(localOperator, fake.address, fake.key)
    await fake.stop()
    await r.registry.remove(localOperator, 1)
    assert.deepEqual(r.registry.list(), [])
    assert.match(r.logs.join('\n'), new RegExp(`was not unpaired: .*${GONE}`))
  })

  it('polls signed health into the row, records why it failed, and sends the key list each time', async () => {
    await r.registry.pair(localOperator, fake.address, fake.key)
    r.database.db.exec(
      'UPDATE conditioners SET version=NULL,interfaces=NULL,last_seen=NULL',
    )
    fake.version = '2.0.1'
    fake.interfaces = [{ name: 'br5', present: true, hooked: false }]
    const edits = r.edits()
    await r.registry.poll(1)
    let view = r.registry.get(1)!
    assert.equal(view.version, '2.0.1')
    assert.deepEqual(view.interfaces, fake.interfaces)
    assert(view.lastSeen != null)
    assert.equal(view.lastError, null)
    assert.deepEqual([view.activeCount, view.maxSlots], [0, 64])
    assert.deepEqual(fake.keyPuts, [[], []])
    assert.equal(
      fake.requests.filter((q) => q.path === '/v1/health')[0]!.keyId,
      'master',
    )
    await fake.stop()
    await r.registry.poll(1)
    view = r.registry.get(1)!
    assert.match(view.lastError!, new RegExp(GONE))
    assert.equal(view.version, '2.0.1')
    assert.deepEqual([view.activeCount, view.maxSlots], [null, null])
    await fake.start()
    // A health answer without the fields leaves them empty.
    fake.version = undefined as unknown as string
    fake.interfaces = undefined as unknown as unknown[]
    fake.activeCount = 3
    fake.maxSlots = undefined
    await r.registry.poll(1)
    view = r.registry.get(1)!
    assert.equal(view.lastError, null)
    assert.deepEqual([view.activeCount, view.maxSlots], [null, null])
    assert.equal(view.version, null)
    assert.equal(view.interfaces, null)
    // The poll is not a settings edit.
    assert.equal(r.edits(), edits)
    await r.registry.poll(9)
  })

  it('records a refused signature as the last error', async () => {
    await r.registry.pair(localOperator, fake.address, fake.key)
    fake.newKey()
    await r.registry.poll(1)
    assert.equal(r.registry.get(1)!.lastError, 'GET /v1/health: not paired')
  })

  it('polls every conditioner on start and every pollMs, and stop() ends the timer', async () => {
    await r.registry.stop()
    r = rig({ pollMs: 20 })
    await r.registry.pair(localOperator, fake.address, fake.key)
    const health = (): number =>
      fake.requests.filter((q) => q.path === '/v1/health').length
    r.registry.start()
    await until(() => health() >= 3, 'three polls')
    await r.registry.stop()
    const stopped = health()
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(health(), stopped)
    // A stopped registry no longer syncs on edits.
    r.registry.syncChanged()
  })

  it('keeps polling after a pass that throws, and logs why', async () => {
    await r.registry.stop()
    r = rig({ pollMs: 20 })
    await r.registry.pair(localOperator, fake.address, fake.key)
    const health = (): number =>
      fake.requests.filter((q) => q.path === '/v1/health').length
    const real = r.registry.pollAll.bind(r.registry)
    let passes = 0
    r.registry.pollAll = async (): Promise<void> => {
      if (passes++ === 0) throw new Error('database is locked')
      await real()
    }
    r.registry.start()
    await until(() => health() >= 2, 'two polls after the failed pass')
    await r.registry.stop()
    assert.ok(
      r.logs.includes('The conditioner health poll failed: database is locked'),
      r.logs.join('\n'),
    )
  })

  it('derives node keys as vectors.json says', () => {
    r.database.db
      .prepare(
        "INSERT INTO conditioners(name,host,port,cert_hash,root_key,added_at) VALUES('v','10.0.0.1',10443,'h',?,0)",
      )
      .run(vectors.pairing.rootKey)
    for (const { keyId, key } of vectors.nodeKeys)
      assert.equal(r.registry.nodeKey(1, keyId).toString('base64url'), key)
    assert.throws(
      () => r.registry.nodeKey(2, 'x'),
      refused(404, /No conditioner 2/),
    )
  })

  it('lists exactly the not-removed nodes (and the master) whose devices use the conditioner, and syncs when that changes', async () => {
    await r.registry.pair(localOperator, fake.address, fake.key)
    const second = await fakeConditioner()
    try {
      await r.registry.pair(localOperator, second.address, second.key)
      await keyLists(second)
    } finally {
      await second.stop()
    }
  })

  async function keyLists(second: FakeConditioner): Promise<void> {
    share(r.database, 'fp-a', 'pixel', { conditioner: 1 })
    share(r.database, 'fp-a', 'iphone', { conditioner: 1 })
    share(r.database, 'fp-gone', 'pixel', { conditioner: 1 }, 1)
    share(r.database, 'fp-b', 'pixel', { conditioner: 2 })
    share(r.database, 'fp-c', 'tv', null)
    share(r.database, 'fp-d', 'tv', {
      setTrafficShape: { method: 'POST', url: 'http://x' },
    })
    r.database.db
      .prepare(
        "INSERT INTO node_devices(node,device,shaping,created_at,updated_at) VALUES(?,'mock',?,0,0)",
      )
      .run(MASTER, JSON.stringify({ conditioner: 1 }))
    assert.deepEqual(r.registry.keyIds(1), ['fp-a', MASTER])
    assert.deepEqual(r.registry.keyIds(2), ['fp-b'])
    assert.deepEqual([fake.keyPuts, second.keyPuts], [[[]], [[]]])
    // A shaping save is an edit: each list is sent after its turn, once
    // for two edits in the same turn.
    r.database.edited()
    r.database.edited()
    await until(
      () => fake.keyPuts.length === 2 && second.keyPuts.length === 2,
      'both key lists',
    )
    assert.deepEqual(fake.keyPuts.at(-1), ['fp-a', MASTER])
    assert.deepEqual(second.keyPuts.at(-1), ['fp-b'])
    // An edit that changes no list sends nothing.
    r.database.edited()
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual([fake.keyPuts.length, second.keyPuts.length], [2, 2])
    // A node removed, or added back, changes only its conditioner's list.
    r.database.db.exec("UPDATE nodes SET removed=1 WHERE fingerprint='fp-a'")
    r.database.edited()
    await until(() => fake.keyPuts.length === 3, 'the node removed')
    assert.deepEqual(fake.keyPuts.at(-1), [MASTER])
    r.database.db.exec("UPDATE nodes SET removed=0 WHERE fingerprint='fp-gone'")
    r.database.edited()
    await until(() => fake.keyPuts.length === 4, 'the node added')
    assert.deepEqual(fake.keyPuts.at(-1), ['fp-gone', MASTER])
    assert.equal(second.keyPuts.length, 2)
    assert.deepEqual(await r.registry.syncKeys(2), ['fp-b'])
    await assert.rejects(
      r.registry.syncKeys(9),
      refused(404, /No conditioner 9/),
    )
  }

  it('keeps a node on a key list while its relay reports addresses shaped there, after no device of it names the conditioner', async () => {
    const shaped = new Map<number, string[]>()
    const s = rig({ shapedOn: (id) => shaped.get(id) ?? [] })
    try {
      await s.registry.pair(localOperator, fake.address, fake.key)
      share(s.database, 'fp-a', 'pixel', { conditioner: 1 })
      assert.deepEqual(s.registry.keyIds(1), ['fp-a'])
      // fp-a's pixel is set to None mid-lease; its relay still has it shaped.
      shaped.set(1, ['fp-a'])
      s.database.db.exec(
        "UPDATE node_devices SET shaping=NULL WHERE node='fp-a'",
      )
      assert.deepEqual(s.registry.keyIds(1), ['fp-a'])
      // Another node with shapes there joins the list, sorted, once.
      shaped.set(1, ['fp-z', 'fp-a'])
      share(s.database, 'fp-b', 'pixel', { conditioner: 1 })
      assert.deepEqual(s.registry.keyIds(1), ['fp-a', 'fp-b', 'fp-z'])
      // Its relay cleared them: the key leaves the list.
      shaped.clear()
      s.registry.syncChanged()
      await until(
        () => JSON.stringify(fake.keyPuts.at(-1)) === '["fp-b"]',
        'the key list without fp-a',
      )
    } finally {
      await s.registry.stop()
      s.database.db.close()
    }
  })

  it('does not send the list again when a send from before a re-pair fails after it', async () => {
    await r.registry.pair(localOperator, fake.address, fake.key)
    share(r.database, 'fp-a', 'pixel', { conditioner: 1 })
    const puts = (): number =>
      fake.requests.filter((q) => q.path === '/v1/keys').length
    fake.holdKeys = true
    r.database.edited()
    await until(() => puts() === 2, 'the send that gets no answer')
    fake.holdKeys = false
    fake.newKey()
    await r.registry.pair(localOperator, fake.address, fake.key)
    assert.equal(puts(), 3)
    fake.dropHeld()
    await until(
      () => r.logs.some((line) => line.includes('key list of conditioner 1')),
      'the failure logged',
    )
    r.database.edited()
    await new Promise((done) => setTimeout(done, 100))
    assert.equal(puts(), 3)
    assert.deepEqual(fake.allowedKeys, ['fp-a'])
  })

  it('sends the key list again after a failure, on the next change', async () => {
    await r.registry.pair(localOperator, fake.address, fake.key)
    await fake.stop()
    share(r.database, 'fp-a', 'pixel', { conditioner: 1 })
    r.database.edited()
    await until(
      () => r.logs.some((line) => line.includes('key list of conditioner 1')),
      'the failure logged',
    )
    await fake.start()
    r.database.edited()
    await until(() => fake.keyPuts.length === 2, 'the list sent')
    assert.deepEqual(fake.keyPuts.at(-1), ['fp-a'])
  })
})

describe('Conditioner helpers', () => {
  it('parses host:port addresses, IPv6 in brackets', () => {
    assert.deepEqual(parseConditionerAddress('10.10.7.1:10443'), {
      host: '10.10.7.1',
      port: 10443,
    })
    assert.deepEqual(parseConditionerAddress(' [fd00::1]:10443 '), {
      host: 'fd00::1',
      port: 10443,
    })
    assert.equal(
      conditionerAddress({ host: 'fd00::1', port: 1 }),
      '[fd00::1]:1',
    )
    assert.equal(conditionerAddress({ host: 'udm.lan', port: 2 }), 'udm.lan:2')
    for (const bad of [
      '10.10.7.1',
      '10.10.7.1:0',
      'h:70000',
      'https://h:1',
      'u@h:1',
    ])
      assert.throws(
        () => parseConditionerAddress(bad),
        refused(400, /host:port/),
      )
  })

  it('says why a request failed', () => {
    assert.equal(failureOf(new Error('plain')), 'plain')
    assert.equal(
      failureOf(
        Object.assign(new Error('fetch failed'), {
          cause: new Error('ECONNREFUSED'),
        }),
      ),
      'ECONNREFUSED',
    )
    assert.equal(failureOf('text'), 'text')
  })

  it('lets a node reader or a device manager list, and no one else', () => {
    const actor = (role: Actor['role'], permissions?: string[]): Actor =>
      ({
        role,
        label: 'key:1',
        ...(permissions == null ? {} : { permissions }),
      }) as Actor
    allowConditionerList(actor('manager'))
    allowConditionerList(actor('manager', ['nodes.read']))
    allowConditionerList(actor('manager', ['testDevices.manage']))
    for (const who of [actor('developer'), actor('manager', ['nodes.change'])])
      assert.throws(
        () => allowConditionerList(who),
        /nodes\.read or testDevices\.manage/,
      )
  })
})

const python =
  spawnSync('python3', ['-c', 'import sys; assert sys.version_info >= (3, 9)'])
    .status === 0

describe('ConditionerRegistry against the Python service', function () {
  this.timeout(60_000)
  const packageDir = path.join(repoRoot, 'udm-conditioner')
  let dir: string
  let service: ReturnType<typeof spawn>
  let key: string
  let address: string
  let r: Rig

  before(async function () {
    if (!python) this.skip()
    dir = root('udm-registry-')
    const certificate = createCertificate(['127.0.0.1'])
    writeFileSync(path.join(dir, 'cert.pem'), certificate.cert)
    writeFileSync(path.join(dir, 'key.pem'), certificate.key)
    service = spawn(
      'python3',
      [
        '-m',
        'tests.serve_fake',
        path.join(dir, 'cert.pem'),
        path.join(dir, 'key.pem'),
        path.join(dir, 'state'),
      ],
      {
        cwd: packageDir,
        env: { ...process.env, PYTHONPATH: `${packageDir}/src:${packageDir}` },
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    )
    const lines = createInterface({ input: service.stdout! })[
      Symbol.asyncIterator
    ]()
    key = String((await lines.next()).value)
    address = `127.0.0.1:${String((await lines.next()).value)}`
    r = rig()
  })

  after(async () => {
    await r?.registry.stop()
    r?.database.db.close()
    service?.stdin?.end()
    if (dir != null) rmSync(dir, { recursive: true, force: true })
  })

  it('pairs, polls health, sends a node key list the service accepts, and unpairs on remove', async () => {
    const view = await r.registry.pair(localOperator, address, key)
    assert.match(view.version!, /^\d+\.\d+\.\d+/)
    assert.deepEqual(
      (view.interfaces as Array<{ name: string }>).map((i) => i.name),
      ['br10'],
    )
    await r.registry.poll(view.id)
    assert.equal(r.registry.get(view.id)!.lastError, null)
    share(r.database, 'fp-node', 'pixel', { conditioner: view.id })
    assert.deepEqual(await r.registry.syncKeys(view.id), ['fp-node'])
    // The node's derived key now signs a request the service accepts.
    const signed = await conditionerRequest({
      address,
      certHash: view.certHash,
      method: 'GET',
      path: '/v1/shape',
      key: r.registry.nodeKey(view.id, 'fp-node'),
      keyId: 'fp-node',
    })
    assert.equal(signed.status, 200, JSON.stringify(signed.body))
    r.database.db.exec('DELETE FROM node_devices')
    await r.registry.remove(localOperator, view.id)
    const health = await conditionerRequest({
      address,
      certHash: view.certHash,
      method: 'GET',
      path: '/v1/health',
    })
    assert.deepEqual(health.body, {
      ok: true,
      version: view.version,
      paired: false,
    })
  })
})
