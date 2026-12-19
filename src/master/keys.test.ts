import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import { Changes } from './changes.js'
import { MasterDatabase } from './database.js'
import {
  asPermissionList,
  MasterKeys,
  storedPermissions,
  type MasterKey,
} from './keys.js'
import { can } from './permissions.js'
import { localOperator, type Actor } from './roles.js'

const fresh = (): { database: MasterDatabase; keys: MasterKeys } => {
  const database = new MasterDatabase(new DatabaseSync(':memory:'))
  database.db.exec(
    "INSERT INTO accounts(id,name,email,role,created_at) VALUES(7,'Dev','dev@example.test','developer',0)",
  )
  return { database, keys: new MasterKeys(database) }
}
const dev: Actor = { role: 'developer', accountId: 7, label: 'account:7' }
const actorOf = (keys: MasterKeys, made: MasterKey): Actor =>
  keys.actor(keys.authenticate((made as { token?: string }).token)!)

describe('API keys with a permission list', () => {
  it('K1 stores a list as JSON in the shared order without duplicates, and reads it back; no list is absent', () => {
    const { database, keys } = fresh()
    const made = keys.create(dev, {
      role: 'developer',
      name: 'devices',
      permissions: [
        'testDevices.lease',
        'testDevices.read',
        'testDevices.lease',
      ],
    })
    assert.deepEqual(made.permissions, [
      'testDevices.read',
      'testDevices.lease',
    ])
    assert.equal(
      (
        database.db
          .prepare('SELECT permissions FROM api_keys WHERE id=?')
          .get(made.id) as { permissions: string }
      ).permissions,
      '["testDevices.read","testDevices.lease"]',
    )
    assert.deepEqual(keys.get(made.id)!.permissions, [
      'testDevices.read',
      'testDevices.lease',
    ])
    assert.deepEqual(
      keys.list().find((key) => key.id === made.id)!.permissions,
      ['testDevices.read', 'testDevices.lease'],
    )
    const plain = keys.create(dev, { role: 'developer', name: 'plain' })
    assert.equal('permissions' in plain, false)
    assert.equal('permissions' in keys.get(plain.id)!, false)
    assert.equal(
      (
        database.db
          .prepare('SELECT permissions FROM api_keys WHERE id=?')
          .get(plain.id) as { permissions: unknown }
      ).permissions,
      null,
    )
    // The actor carries the list, and the creator's current role still caps it.
    const actor = actorOf(keys, made)
    assert.deepEqual(actor.permissions, [
      'testDevices.read',
      'testDevices.lease',
    ])
    assert.equal(can(actor, 'testDevices.lease'), true)
    assert.equal(can(actor, 'runs.request'), false)
    assert.equal(actorOf(keys, plain).permissions, undefined)
    database.db.exec("UPDATE accounts SET role='tester' WHERE id=7")
    const demoted = actorOf(keys, made)
    assert.equal(demoted.role, 'tester')
    assert.equal(can(demoted, 'testDevices.lease'), false)
    assert.equal(can(demoted, 'testDevices.read'), true)
  })

  it('K2 refuses an unknown name, an empty list, and a list wider than the role or the creator', () => {
    const { keys } = fresh()
    assert.throws(
      () => keys.create(dev, { role: 'developer', permissions: ['nope.read'] }),
      /^Error: Unknown permission nope\.read\b/,
    )
    assert.throws(
      () => keys.create(dev, { role: 'developer', permissions: [] }),
      /A permission list needs at least one permission; leave it out for the role's permissions/,
    )
    assert.throws(
      () =>
        keys.create(dev, {
          role: 'tester',
          permissions: ['testDevices.lease'],
        }),
      /^Error: The tester role cannot use testDevices\.lease$/,
    )
    // An administrator's key list holds what the developer creator lacks.
    assert.throws(
      () =>
        keys.create(
          { ...dev, permissions: ['keys.create', 'testDevices.read'] },
          { role: 'developer', permissions: ['testDevices.lease'] },
        ),
      /A key cannot have permissions its creator does not have/,
    )
    assert.throws(() => asPermissionList('builds.read'))
    assert.equal(storedPermissions(null), undefined)
    // A stored or replicated list drops a name this release does not know
    // (a newer master's), which only narrows; creation still refuses one (above).
    assert.deepEqual(storedPermissions('["builds.read","some.future"]'), [
      'builds.read',
    ])
    assert.deepEqual(storedPermissions('["some.future"]'), [])
  })

  it('K3 a listed creator key makes only listed keys within its own list, and one without keys.create none', () => {
    const { keys } = fresh()
    const maker = actorOf(
      keys,
      keys.create(localOperator, {
        role: 'developer',
        name: 'maker',
        permissions: ['keys.create', 'testDevices.read'],
      }),
    )
    assert.throws(
      () => keys.create(maker, { role: 'developer' }),
      /A key with a permission list can only make keys with a list/,
    )
    assert.throws(
      () =>
        keys.create(maker, { role: 'tester', permissions: ['builds.read'] }),
      /A key cannot have permissions its creator does not have/,
    )
    const made = keys.create(maker, {
      role: 'tester',
      permissions: ['testDevices.read'],
    })
    assert.deepEqual(made.permissions, ['testDevices.read'])
    const devices = actorOf(
      keys,
      keys.create(localOperator, {
        role: 'developer',
        permissions: ['testDevices.read', 'testDevices.lease'],
      }),
    )
    assert.throws(
      () =>
        keys.create(devices, {
          role: 'tester',
          permissions: ['testDevices.read'],
        }),
      /^Error: This key's permission list does not include keys\.create$/,
    )
  })

  it('K4 audits the creation and records the key’s change, as for a key without a list', () => {
    const { database, keys } = fresh()
    const changes = new Changes(database, (_area, value) => value)
    database.change('account', 7)
    const start = changes.revision()
    const made = keys.create(dev, {
      role: 'developer',
      permissions: ['testDevices.read'],
    })
    const audit = database.db
      .prepare("SELECT actor,target FROM audit WHERE action='key.create'")
      .all() as Array<{ actor: unknown; target: string }>
    assert.deepEqual(
      audit.map((row) => [row.actor, row.target]),
      [[7, made.id]],
    )
    const since = changes.since(start)
    assert(since.kind === 'changes')
    assert.deepEqual(
      since.changes.map((change) => [change.entity, change.key]),
      [['key', made.id]],
    )
    assert.equal(
      since.changes[0]!.value!.row.permissions,
      '["testDevices.read"]',
    )
  })

  it('K5 a developer may make a key that lists testDevices.cloud, which a tester key may not hold', () => {
    const { keys } = fresh()
    const made = keys.create(dev, {
      role: 'developer',
      name: 'cloud phones',
      permissions: ['testDevices.read', 'testDevices.cloud'],
    })
    assert.deepEqual(made.permissions, [
      'testDevices.read',
      'testDevices.cloud',
    ])
    assert.equal(can(actorOf(keys, made), 'testDevices.cloud'), true)
    assert.equal(can(actorOf(keys, made), 'testDevices.lease'), false)
    assert.equal(
      can(
        actorOf(keys, keys.create(dev, { role: 'developer', name: 'all' })),
        'testDevices.cloud',
      ),
      true,
    )
    assert.throws(
      () =>
        keys.create(dev, {
          role: 'tester',
          permissions: ['testDevices.cloud'],
        }),
      /^Error: The tester role cannot use testDevices\.cloud$/,
    )
  })

  it('K6 no list lifts a developer to audit.read; a manager key gets it, and a manager list without it leaves it out', () => {
    const { keys } = fresh()
    assert.throws(
      () =>
        keys.create(localOperator, {
          role: 'developer',
          permissions: ['testDevices.read', 'testDevices.lease', 'audit.read'],
        }),
      /^Error: The developer role cannot use audit\.read$/,
    )
    const manager = actorOf(
      keys,
      keys.create(localOperator, { role: 'manager', name: 'manager' }),
    )
    assert.equal(can(manager, 'audit.read'), true)
    const noAudit = actorOf(
      keys,
      keys.create(localOperator, {
        role: 'manager',
        name: 'manager-noaudit',
        permissions: ['testDevices.read', 'testDevices.lease'],
      }),
    )
    assert.equal(can(noAudit, 'testDevices.read'), true)
    assert.equal(can(noAudit, 'audit.read'), false)
    const listed = keys.create(localOperator, {
      role: 'manager',
      permissions: ['testDevices.read', 'audit.read'],
    })
    assert.deepEqual(listed.permissions, ['testDevices.read', 'audit.read'])
    assert.equal(can(actorOf(keys, listed), 'audit.read'), true)
  })
})

describe('An actor as it stands now', () => {
  it('reads a key’s actor again, and none once it is revoked, expired or its creator disabled; an account’s current role, and none once it is disabled or removed; the local operator as it was', () => {
    const { database, keys } = fresh()
    const made = keys.create(dev, {
      role: 'developer',
      name: 'waits',
      permissions: ['testDevices.lease', 'testDevices.cloud'],
    })
    const actor = actorOf(keys, made)
    assert.deepEqual(keys.current(actor), actor)
    // The creator's role is lowered: the key acts no higher.
    database.db.exec("UPDATE accounts SET role='tester' WHERE id=7")
    assert.equal(keys.current(actor)!.role, 'tester')
    assert.equal(keys.current(dev)!.role, 'tester')
    assert.equal(keys.current({ ...dev, label: 'host:7' })!.label, 'host:7')
    // Disabled, then removed: neither the account nor its key acts.
    database.db.exec('UPDATE accounts SET disabled=1 WHERE id=7')
    assert.equal(keys.current(actor), undefined)
    assert.equal(keys.current(dev), undefined)
    database.db.exec('UPDATE accounts SET disabled=0, removed_at=1 WHERE id=7')
    assert.equal(keys.current(dev), undefined)
    database.db.exec('UPDATE accounts SET removed_at=NULL WHERE id=7')
    assert.notEqual(keys.current(actor), undefined)
    // Revoked, expired, or gone.
    keys.revoke(localOperator, made.id)
    assert.equal(keys.current(actor), undefined)
    const expiring = keys.create(dev, { role: 'tester', name: 'brief' })
    const brief = actorOf(keys, expiring)
    database.db
      .prepare('UPDATE api_keys SET expires_at=? WHERE id=?')
      .run(database.now() - 1, expiring.id)
    assert.equal(keys.current(brief), undefined)
    assert.equal(keys.current({ ...brief, label: 'key:none' }), undefined)
    assert.equal(keys.current({ ...dev, label: 'account:none' }), undefined)
    assert.equal(keys.current(localOperator), localOperator)
  })
})
