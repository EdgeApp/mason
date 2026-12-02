import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import { Changes, publishedSettings } from './changes.js'
import { MasterDatabase } from './database.js'
import {
  clusterArea,
  hostArea,
  hostProjection,
  sshCertHoursOf,
} from './hostSettings.js'
import { localOperator, type Actor } from './roles.js'
import { Settings } from './settings.js'

const manager: Actor = { role: 'manager', accountId: 2, label: 'account:2' }
const admin: Actor = { role: 'admin', accountId: 1, label: 'account:1' }
const settingsOn = (): {
  database: MasterDatabase
  settings: Settings
  changes: Changes
} => {
  const database = new MasterDatabase(new DatabaseSync(':memory:'))
  database.db.exec(
    "INSERT INTO accounts(id,name,email,role,created_at) VALUES(1,'Ada','ada@example.test','admin',0),(2,'Mo','mo@example.test','manager',0)",
  )
  const settings = new Settings(database)
  settings.register('host', hostArea)
  settings.register('cluster', clusterArea)
  settings.register('plain', { validate: (input) => input as never })
  return {
    database,
    settings,
    changes: new Changes(database, hostProjection),
  }
}

describe('What the host receives of published settings', () => {
  it('U4.3c storage reaches the host without the account that made its key; other areas pass through', () => {
    const s3 = {
      endpoint: 'https://sfo3.digitaloceanspaces.com',
      bucket: 'b',
      region: 'sfo3',
      accessKeyId: 'KEY12345',
      secretAccessKey: 'secret-1234',
    }
    assert.deepEqual(
      hostProjection('storage', {
        driver: 's3',
        s3,
        managed: { account: 'do', keyId: 'KEY12345' },
      }),
      { driver: 's3', s3 },
    )
    assert.deepEqual(hostProjection('storage', { driver: 'disk' }), {
      driver: 'disk',
    })
    assert.deepEqual(hostProjection('host', { origin: 'https://h' }), {
      origin: 'https://h',
    })
  })
})

describe('The cluster setting', () => {
  it('C1 validates 1–720 hours, defaults to 72 with nothing stored, and an area with no defaults reads as nothing', async () => {
    const { settings } = settingsOn()
    assert.deepEqual(settings.value('cluster'), { offlineGraceHours: 72 })
    assert.deepEqual(settings.get(admin, 'cluster'), { offlineGraceHours: 72 })
    assert.equal(settings.value('plain'), undefined)
    assert.deepEqual(settings.get(admin, 'plain'), {})
    for (const bad of [0, 721, 1.5, 'x'])
      await assert.rejects(
        settings.set(admin, 'cluster', { offlineGraceHours: bad }),
        String(bad),
      )
    assert.deepEqual(
      await settings.set(admin, 'cluster', { offlineGraceHours: 720 }),
      { offlineGraceHours: 720 },
    )
    assert.deepEqual(await settings.set(admin, 'cluster', {}), {
      offlineGraceHours: 72,
    })
    assert.deepEqual(
      await settings.set(admin, 'cluster', { offlineGraceHours: 1 }),
      { offlineGraceHours: 1 },
    )
    assert.deepEqual(settings.value('cluster'), { offlineGraceHours: 1 })
  })

  it('C2 only an administrator changes it; a manager reads it', async () => {
    const { settings } = settingsOn()
    await assert.rejects(
      settings.set(manager, 'cluster', { offlineGraceHours: 24 }),
      /manager role/,
    )
    assert.deepEqual(settings.get(manager, 'cluster'), {
      offlineGraceHours: 72,
    })
    await settings.set(admin, 'cluster', { offlineGraceHours: 24 })
    assert.deepEqual(settings.get(manager, 'cluster'), {
      offlineGraceHours: 24,
    })
  })

  it('C3 the host area ignores and drops a grace an older client sends', async () => {
    const { settings } = settingsOn()
    assert.deepEqual(
      await settings.set(localOperator, 'host', {
        origin: 'https://h.example.test',
        offlineGraceHours: 24,
      }),
      { origin: 'https://h.example.test' },
    )
    assert.deepEqual(settings.value('host'), {
      origin: 'https://h.example.test',
    })
    assert.deepEqual(settings.value('cluster'), { offlineGraceHours: 72 })
  })

  it('C4 is published; the host projection carries the cluster grace, and a cluster write records both', async () => {
    assert((publishedSettings as readonly string[]).includes('cluster'))
    const { settings, changes } = settingsOn()
    await settings.set(localOperator, 'host', {
      origin: 'https://h.example.test',
    })
    const host = (): unknown =>
      JSON.parse(String(changes.projection('setting', 'host')!.row.value))
    // Nothing stored for cluster: its default, 72.
    assert.deepEqual(host(), {
      origin: 'https://h.example.test',
      offlineGraceHours: 72,
    })
    assert.equal(changes.projection('setting', 'cluster'), undefined)
    const start = changes.revision()
    await settings.set(admin, 'cluster', { offlineGraceHours: 5 })
    const since = changes.since(start)
    assert(since.kind === 'changes')
    assert.deepEqual(
      since.changes.map((change) => [change.entity, change.key]).sort(),
      [
        ['setting', 'cluster'],
        ['setting', 'host'],
      ],
    )
    assert.deepEqual(host(), {
      origin: 'https://h.example.test',
      offlineGraceHours: 5,
    })
    assert.deepEqual(
      JSON.parse(String(changes.projection('setting', 'cluster')!.row.value)),
      { offlineGraceHours: 5 },
    )
  })

  it('C5 sshCertHours: 24 to 720, stored only once a write names it, kept by a write that leaves it out', async () => {
    const { settings, changes } = settingsOn()
    // Nothing stored: no field, and its readers answer 24.
    assert.equal(settings.value('cluster')!.sshCertHours, undefined)
    assert.equal(sshCertHoursOf(settings.value('cluster')), 24)
    assert.equal(sshCertHoursOf(undefined), 24)
    // A grace-only write with nothing stored stores the grace alone.
    await settings.set(admin, 'cluster', { offlineGraceHours: 72 })
    assert.deepEqual(settings.value('cluster'), { offlineGraceHours: 72 })
    for (const hours of [23, 721, 24.5, '48']) {
      await assert.rejects(
        settings.set(admin, 'cluster', {
          offlineGraceHours: 72,
          sshCertHours: hours,
        }),
        /cluster\.sshCertHours is a whole number of hours from 24 to 720/,
      )
    }
    await settings.set(admin, 'cluster', {
      offlineGraceHours: 72,
      sshCertHours: 48,
    })
    assert.equal(sshCertHoursOf(settings.value('cluster')), 48)
    // An older client's grace-only write keeps the stored hours.
    await settings.set(admin, 'cluster', { offlineGraceHours: 10 })
    assert.deepEqual(settings.value('cluster'), {
      offlineGraceHours: 10,
      sshCertHours: 48,
    })
    // The manager is refused, as for the grace.
    await assert.rejects(
      settings.set(manager, 'cluster', {
        offlineGraceHours: 10,
        sshCertHours: 24,
      }),
    )
    // The host projection reads the grace alone.
    await settings.set(localOperator, 'host', {
      origin: 'https://h.example.test',
    })
    assert.deepEqual(
      JSON.parse(String(changes.projection('setting', 'host')!.row.value)),
      { origin: 'https://h.example.test', offlineGraceHours: 10 },
    )
  })
})
