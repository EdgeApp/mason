import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { controlRequest } from '../node/control.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { FakeConditioner, fakeConditioner } from '../test/fakeConditioner.js'
import { localOperator } from './roles.js'

// API answers are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))

describe('UDM conditioners through the master API and the control socket', function () {
  this.timeout(120_000)
  let c: Cluster
  let fake: FakeConditioner
  const keys: Record<string, string> = {}

  before(async () => {
    c = await cluster(root('conditioners-api-'), { workers: [{ name: 'w1' }] })
    fake = await fakeConditioner()
    const master = c.master.master!
    const make = (name: string, body: Json): void => {
      keys[name] = master.keys.create(localOperator, { name, ...body }).token
    }
    make('manager', { role: 'manager' })
    make('reader', { role: 'manager', permissions: ['nodes.read'] })
    make('deviceManager', {
      role: 'manager',
      permissions: ['testDevices.manage'],
    })
    make('developer', { role: 'developer' })
  })
  after(async () => {
    await c?.close()
    await fake?.stop()
  })

  it('routes a masonudm1: key to the registry and a mason1: key to the link path; a malformed key gets 400 naming the format', async () => {
    const paired = await c.api(
      'POST',
      '/api/v2/nodes',
      { address: fake.address, key: fake.key },
      keys.manager,
    )
    assert.equal(paired.status, 201, paired.text)
    assert.deepEqual(paired.json, {
      kind: 'udm-conditioner',
      conditioner: {
        id: 1,
        name: 'UDM 127.0.0.1',
        host: '127.0.0.1',
        port: Number(fake.address.split(':')[1]),
        certHash: fake.certHash,
        version: '2.0.0',
      },
    })
    assert.equal(fake.pairedTo, c.master.master!.identity.fingerprint)
    // No node was added.
    assert.equal(
      (await c.api('GET', '/api/v2/nodes')).json.length,
      c.master.master!.registry.list().length,
    )
    const malformed = await c.api(
      'POST',
      '/api/v2/nodes',
      { address: fake.address, key: 'masonudm1:nope' },
      keys.manager,
    )
    assert.equal(malformed.status, 400)
    assert.match(malformed.json.error, /masonudm1:<certHash>\.<secret>/)
    const extra = await c.api(
      'POST',
      '/api/v2/nodes',
      { address: fake.address, key: fake.key, name: 'x' },
      keys.manager,
    )
    assert.equal(extra.status, 400)
    assert.match(
      extra.json.error,
      /\{address, key\} only; it has no field name/,
    )
    // Already paired: the advice to make a new key.
    const again = await c.api(
      'POST',
      '/api/v2/nodes',
      { address: fake.address, key: fake.key },
      keys.manager,
    )
    assert.equal(again.status, 409)
    assert.match(
      again.json.error,
      /already paired; run `mason-udm-conditioner --new-key` on the gateway/,
    )
    // A mason1: key still goes to the node link path.
    const node = await c.api(
      'POST',
      '/api/v2/nodes',
      { address: fake.address, key: 'mason1:nope' },
      keys.manager,
    )
    assert.equal(node.status, 400)
    assert.doesNotMatch(node.json.error, /masonudm1/)
    // Pairing is nodes.change.
    assert.equal(
      (
        await c.api(
          'POST',
          '/api/v2/nodes',
          { address: fake.address, key: fake.key },
          keys.reader,
        )
      ).status,
      403,
    )
  })

  it('lists for nodes.read or testDevices.manage, and changes only with nodes.change', async () => {
    for (const who of ['manager', 'reader', 'deviceManager']) {
      const list = await c.api(
        'GET',
        '/api/v2/conditioners',
        undefined,
        keys[who],
      )
      assert.equal(list.status, 200, `${who}: ${list.text}`)
      assert.deepEqual(
        list.json.map((entry: Json) => [entry.id, entry.name]),
        [[1, 'UDM 127.0.0.1']],
      )
      assert.equal(list.json[0].rootKey, undefined)
    }
    const developer = await c.api(
      'GET',
      '/api/v2/conditioners',
      undefined,
      keys.developer,
    )
    assert.equal(developer.status, 403)
    assert.match(developer.json.error, /nodes\.read or testDevices\.manage/)
    for (const who of ['reader', 'deviceManager', 'developer']) {
      assert.equal(
        (
          await c.api(
            'PATCH',
            '/api/v2/conditioners/1',
            { name: 'Nope' },
            keys[who],
          )
        ).status,
        403,
        who,
      )
      assert.equal(
        (await c.api('DELETE', '/api/v2/conditioners/1', undefined, keys[who]))
          .status,
        403,
        who,
      )
    }
    const renamed = await c.api(
      'PATCH',
      '/api/v2/conditioners/1',
      { name: 'VM gateway' },
      keys.manager,
    )
    assert.equal(renamed.status, 200, renamed.text)
    assert.equal(renamed.json.name, 'VM gateway')
    const unknown = await c.api(
      'PATCH',
      '/api/v2/conditioners/1',
      { name: 'x', host: 'y' },
      keys.manager,
    )
    assert.equal(unknown.status, 400)
    assert.match(unknown.json.error, /no field host/)
    for (const id of ['9', 'x', '01'])
      assert.equal(
        (
          await c.api(
            'PATCH',
            `/api/v2/conditioners/${id}`,
            { name: 'x' },
            keys.manager,
          )
        ).status,
        404,
        id,
      )
  })

  it('answers nodes.add and conditioners.* on the control socket', async () => {
    const dir = c.master.dir
    const list = (await controlRequest(dir, 'conditioners.list')) as Json
    assert.deepEqual(
      list.map((entry: Json) => entry.name),
      ['VM gateway'],
    )
    assert.equal(
      (
        (await controlRequest(dir, 'conditioners.rename', {
          conditioner: 'VM gateway',
          name: 'Lab gateway',
        })) as Json
      ).name,
      'Lab gateway',
    )
    assert.equal(
      (
        (await controlRequest(dir, 'conditioners.rename', {
          conditioner: '1',
          name: 'VM gateway',
        })) as Json
      ).id,
      1,
    )
    // Re-paired after --new-key, through nodes.add: the same id and name.
    const key = fake.newKey()
    const repaired = (await controlRequest(dir, 'nodes.add', {
      address: fake.address,
      key,
    })) as Json
    assert.deepEqual(
      [repaired.kind, repaired.conditioner.id, repaired.conditioner.name],
      ['udm-conditioner', 1, 'VM gateway'],
    )
    await assert.rejects(
      controlRequest(dir, 'conditioners.remove', { conditioner: 'Nobody' }),
      /No conditioner Nobody/,
    )
  })

  it('sends the key list when a node using the conditioner is removed, and refuses to remove a conditioner in use', async () => {
    const master = c.master.master!
    const w1 = c.fingerprint('w1')
    master.database.db
      .prepare(
        'INSERT INTO node_devices(node,device,shaping,created_at,updated_at) VALUES(?,?,?,0,0)',
      )
      .run(w1, 'pixel', JSON.stringify({ conditioner: 1 }))
    master.database.edited()
    await c.until(
      () => fake.keyPuts.at(-1)?.[0] === w1,
      10_000,
      'the worker on the list',
    )
    const refused = await c.api(
      'DELETE',
      '/api/v2/conditioners/1',
      undefined,
      keys.manager,
    )
    assert.equal(refused.status, 409)
    assert.match(
      refused.json.error,
      /^conditioner VM gateway is used by 1 device: w1\/pixel; set their traffic shaping to something else first$/,
    )
    master.registry.remove(w1)
    await c.until(
      () => fake.keyPuts.at(-1)?.length === 0,
      10_000,
      'the worker off the list',
    )
    const removed = await c.api(
      'DELETE',
      '/api/v2/conditioners/1',
      undefined,
      keys.manager,
    )
    assert.equal(removed.status, 200, removed.text)
    assert.equal(fake.paired, false)
    assert.deepEqual(
      (await c.api('GET', '/api/v2/conditioners', undefined, keys.manager))
        .json,
      [],
    )
    assert.deepEqual(
      master.database.db
        .prepare(
          "SELECT action FROM audit WHERE action LIKE 'conditioner.%' ORDER BY rowid",
        )
        .all()
        .map((row) => row.action),
      [
        'conditioner.pair',
        'conditioner.rename',
        'conditioner.rename',
        'conditioner.rename',
        'conditioner.pair',
        'conditioner.remove',
      ],
    )
  })
})
