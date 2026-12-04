import assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import {
  clusterPermissions,
  isClusterPermission,
  permissionAreas,
  permissionAreasOf,
  permissions,
} from '../shared/permissions.js'
import {
  actorPermissions,
  allow,
  allowRole,
  can,
  listRefusal,
  permissionsOf,
  roleCan,
} from './permissions.js'
import { roles, type Actor } from './roles.js'

const NEW = [
  'testDevices.read',
  'testDevices.lease',
  'testDevices.manage',
  'testDevices.cloud',
  'testDevices.shell',
  'testMachines.lease',
  'testMachines.manage',
  'testStorage.use',
  'testStorage.admin',
]
const key = (fields: Partial<Actor> = {}): Actor => ({
  role: 'developer',
  keyId: 'k',
  label: 'key:k',
  scopes: { projects: [], branches: [] },
  ...fields,
})

describe('The cluster permissions and per-key permission lists', () => {
  it('P1 gives the test-device, test-machine and test-storage permissions their default roles', () => {
    const newOf = (role: (typeof roles)[number]): string[] =>
      permissionsOf(role).filter((name) => NEW.includes(name))
    assert.deepEqual(newOf('tester'), ['testDevices.read'])
    // Developers lease cloud phones too, within the cloud budget.
    assert.deepEqual(newOf('developer'), [
      'testDevices.read',
      'testDevices.lease',
      'testDevices.cloud',
    ])
    assert.deepEqual(newOf('manager'), [
      'testDevices.read',
      'testDevices.lease',
      'testDevices.manage',
      'testDevices.cloud',
      'testMachines.lease',
      'testStorage.use',
    ])
    assert.deepEqual(newOf('admin'), NEW)
  })

  it('P2 lists the cluster permissions once, in order, each a known permission', () => {
    assert.deepEqual([...clusterPermissions], [...NEW, 'audit.read'])
    for (const name of clusterPermissions)
      assert((permissions as readonly string[]).includes(name), name)
    assert(isClusterPermission('testDevices.lease'))
    assert(isClusterPermission('testStorage.use'))
    assert(isClusterPermission('testStorage.admin'))
    assert(isClusterPermission('audit.read'))
    assert(!isClusterPermission('runs.request'))
  })

  it('P3 groups every permission into the form’s areas exactly once, and an unlabelled prefix under itself', () => {
    const all = permissionAreas.flatMap((area) => area.names)
    assert.deepEqual([...all].sort(), [...permissions].sort())
    assert.equal(new Set(all).size, all.length)
    assert.equal(permissionAreas[0]!.label, 'Builds and apps')
    const devices = permissionAreas.find((area) => area.area === 'testDevices')!
    assert.equal(devices.label, 'Test devices')
    assert.deepEqual(devices.names, NEW.slice(0, 5))
    const machines = permissionAreas.find(
      (area) => area.area === 'testMachines',
    )!
    assert.equal(machines.label, 'Test machines')
    const storage = permissionAreas.find((area) => area.area === 'testStorage')!
    assert.equal(storage.label, 'Test storage')
    assert.deepEqual(storage.names, ['testStorage.use', 'testStorage.admin'])
    assert.equal(
      permissionAreas.indexOf(storage),
      permissionAreas.indexOf(machines) + 1,
    )
    // A later phase appends later.*: it shows under its prefix until labelled.
    const later = permissionAreasOf([
      ...permissions,
      'later.read',
      'later.read',
    ])
    assert.deepEqual(later.at(-1), {
      area: 'later',
      label: 'later',
      names: ['later.read'],
    })
  })

  it('P4 can: a key without a list is its role; a list narrows it, even at admin', () => {
    for (const role of roles)
      for (const action of permissions)
        assert.equal(
          can(key({ role }), action),
          roleCan(role, action),
          `${role} ${action}`,
        )
    const listed = key({ role: 'admin', permissions: ['testDevices.read'] })
    assert.equal(can(listed, 'testDevices.read'), true)
    assert.equal(can(listed, 'builds.read'), false)
    assert.equal(can(listed, 'testDevices.lease'), false)
    assert.deepEqual(actorPermissions(listed), ['testDevices.read'])
    assert.deepEqual(actorPermissions(key({ role: 'tester' })), [
      'builds.read',
      'devices.register',
      'testDevices.read',
    ])
    // A creator demoted to tester caps the key's role: role, list and creator must all allow.
    const capped = key({ role: 'tester', permissions: ['testDevices.lease'] })
    assert.equal(can(capped, 'testDevices.lease'), false)
    assert.deepEqual(actorPermissions(capped), [])
  })

  it('P5 allow: scopes do not restrict cluster permissions, and the refusal names the list or the role', () => {
    const scoped = key({ scopes: { projects: ['fixture'], branches: [] } })
    allow(scoped, 'testDevices.lease')
    allow(scoped, 'testDevices.lease', { project: 'other' })
    assert.throws(
      () => allow(scoped, 'runs.request', { project: 'other' }),
      /does not cover that project/,
    )
    assert.throws(
      () => allow(scoped, 'runs.request'),
      /scoped to projects and cannot do that/,
    )
    allow(scoped, 'runs.request', { project: 'fixture' })
    const listed = key({ permissions: ['testDevices.read'] })
    assert.throws(
      () => allowRole(listed, 'builds.read'),
      /^Error: This key's permission list does not include builds\.read$/,
    )
    assert.throws(
      () => allow(listed, 'testDevices.lease'),
      /permission list does not include testDevices\.lease/,
    )
    assert.throws(
      () => allowRole(key({ role: 'tester' }), 'testDevices.lease'),
      /^Error: Not allowed for the tester role$/,
    )
    // Listed but above the role: the role is what refuses.
    assert.throws(
      () =>
        allowRole(
          key({ role: 'tester', permissions: ['testDevices.lease'] }),
          'testDevices.lease',
        ),
      /Not allowed for the tester role/,
    )
    // A worker session's list is its ticket's, not a key's.
    const session: Actor = {
      role: 'developer',
      accountId: 2,
      label: 'account:2',
      permissions: ['testDevices.read'],
    }
    assert.throws(
      () => allowRole(session, 'testDevices.lease'),
      /^Error: This needs the testDevices\.lease permission$/,
    )
    assert.equal(
      listRefusal(listed, 'testDevices.lease'),
      "This key's permission list does not include testDevices.lease",
    )
    assert.equal(listRefusal(listed, 'testDevices.read'), undefined)
    assert.equal(listRefusal(key(), 'testDevices.lease'), undefined)
  })

  it('P6 testDevices.cloud is a developer’s: a key without a list carries it, a list that omits it does not, and a developer may make a key that lists it', () => {
    assert.equal(roleCan('developer', 'testDevices.cloud'), true)
    assert.equal(roleCan('tester', 'testDevices.cloud'), false)
    assert(!permissionsOf('tester').includes('testDevices.cloud'))
    const plain = key()
    assert.equal(can(plain, 'testDevices.cloud'), true)
    assert(actorPermissions(plain).includes('testDevices.cloud'))
    const listed = key({
      permissions: ['testDevices.read', 'testDevices.lease'],
    })
    assert.equal(can(listed, 'testDevices.cloud'), false)
    assert(!actorPermissions(listed).includes('testDevices.cloud'))
    assert.throws(
      () => allow(listed, 'testDevices.cloud'),
      /This key's permission list does not include testDevices\.cloud/,
    )
    const cloud = key({ permissions: ['testDevices.cloud'] })
    assert.equal(can(cloud, 'testDevices.cloud'), true)
    assert.equal(can(key({ role: 'tester' }), 'testDevices.cloud'), false)
  })

  it('P6 audit.read is the last permission, a cluster one, a manager’s and an admin’s, in its own Audit log area', () => {
    assert.equal(permissions.at(-1), 'audit.read')
    assert.equal(clusterPermissions.at(-1), 'audit.read')
    for (const role of roles)
      assert.equal(
        permissionsOf(role).includes('audit.read'),
        role === 'manager' || role === 'admin',
        role,
      )
    assert.deepEqual(permissionAreas.at(-1), {
      area: 'audit',
      label: 'Audit log',
      names: ['audit.read'],
    })
    // Scopes do not restrict it; a list without it narrows even a manager.
    allow(
      key({ role: 'manager', scopes: { projects: ['p'], branches: [] } }),
      'audit.read',
    )
    const narrowed = key({
      role: 'manager',
      permissions: ['testDevices.read', 'testDevices.lease'],
    })
    assert.equal(can(narrowed, 'audit.read'), false)
    assert.throws(
      () => allow(narrowed, 'audit.read'),
      /permission list does not include audit\.read/,
    )
    assert.throws(
      () => allow(key({ role: 'developer' }), 'audit.read'),
      /Not allowed for the developer role/,
    )
  })
})
