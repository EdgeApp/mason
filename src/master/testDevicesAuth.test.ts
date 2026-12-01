import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { LinkError } from '../link/link.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { localOperator } from './roles.js'
import {
  authenticateTestDevicesKey,
  TEST_DEVICES_AUTHENTICATE,
} from './testDevicesAuth.js'

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'tdauth-'))

describe('the master’s testDevices.authenticate', function () {
  this.timeout(120_000)
  let c: Cluster
  before(async () => {
    c = await cluster(root())
  })
  after(async () => {
    await c?.close()
  })

  it('answers the actor of a key, and an error for a malformed, unknown or revoked one', () => {
    const keys = c.master.master!.keys
    const made = keys.create(localOperator, {
      name: 'dev',
      role: 'developer',
      projects: ['fixture'],
    })
    assert.deepEqual(authenticateTestDevicesKey(keys, { token: made.token }), {
      actor: { role: 'developer', keyId: made.id, label: `key:${made.id}` },
    })
    const unknown = { error: 'An API key is required', status: 401 }
    for (const params of [
      undefined,
      null,
      {},
      { token: 7 },
      { token: 'mason_v1_nope.nope' },
      { token: made.token + 'x' },
    ])
      assert.deepEqual(authenticateTestDevicesKey(keys, params), unknown)
    keys.revoke(localOperator, made.id)
    assert.deepEqual(
      authenticateTestDevicesKey(keys, { token: made.token }),
      unknown,
    )
  })

  it('names the creator, and refuses a key whose creator was disabled', async () => {
    const master = c.master.master!
    const person = await master.people.create(localOperator, {
      name: 'Devon',
      role: 'developer',
      emails: ['devon-auth@example.test'],
    })
    const creator = {
      role: 'developer' as const,
      accountId: person.id,
      label: `account:${person.id}`,
    }
    const made = master.keys.create(creator, { name: 'own', role: 'developer' })
    assert.deepEqual(
      authenticateTestDevicesKey(master.keys, { token: made.token }),
      {
        actor: {
          role: 'developer',
          keyId: made.id,
          label: `key:${made.id}`,
          creator: person.id,
        },
      },
    )
    master.database.db
      .prepare('UPDATE accounts SET disabled=1 WHERE id=?')
      .run(person.id)
    const refused = authenticateTestDevicesKey(master.keys, {
      token: made.token,
    })
    assert.equal((refused as { status: number }).status, 403)
  })

  it('a host cannot call it: the method is unknown to a host', async () => {
    const host = await c.startHost('h1')
    const link = host.links!.current()!
    await assert.rejects(
      link.request(TEST_DEVICES_AUTHENTICATE, { token: c.admin }),
      (error: unknown) =>
        error instanceof LinkError && error.code === 'not_allowed',
    )
  })
})
