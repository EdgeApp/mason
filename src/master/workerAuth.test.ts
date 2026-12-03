import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'mocha'
import { Agent, fetch, type Response } from 'undici'
import type { Link, LinkError } from '../link/link.js'
import type { RunningNode } from '../node/serve.js'
import { cluster, type Cluster } from '../test/cluster.js'
import { syncPages, type Sync } from './changes.js'
import { localOperator, type Actor } from './roles.js'
import { WORKER_AUTH_EVENT } from './workerAuth.js'

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'wauth-'))
const insecure = new Agent({ connect: { rejectUnauthorized: false } })

const CLIENT_SECRET = 'oidc-client-secret-6b1f0e'
const S3_SECRET = 's3-secret-access-key-93ad41'

/** Reads a worker's replica tables from its worker.sqlite. */
function replicaOf(
  dir: string,
  name: string,
): {
  revision: number
  keys: Array<Record<string, unknown>>
  accounts: Array<Record<string, unknown>>
  settings: Record<string, unknown>
} {
  const db = new DatabaseSync(path.join(dir, name, 'worker.sqlite'), {
    readOnly: true,
  })
  try {
    const meta = db
      .prepare("SELECT value FROM auth_meta WHERE key='revision'")
      .get() as { value: string } | undefined
    return {
      revision: Number(meta?.value ?? 0),
      keys: db.prepare('SELECT * FROM auth_keys ORDER BY id').all() as Array<
        Record<string, unknown>
      >,
      accounts: db
        .prepare('SELECT * FROM auth_accounts ORDER BY id')
        .all() as Array<Record<string, unknown>>,
      settings: Object.fromEntries(
        (
          db.prepare('SELECT area,value FROM auth_settings').all() as Array<{
            area: string
            value: string
          }>
        ).map((row) => [row.area, JSON.parse(row.value) as unknown]),
      ),
    }
  } finally {
    db.close()
  }
}

describe('the workers’ key replicas', function () {
  this.timeout(120_000)
  let c: Cluster
  let dir: string
  let worker: RunningNode
  let person: number
  let listed: { id: string; token: string }
  const events: unknown[] = []
  const devices = async (token: string): Promise<Response> =>
    await fetch(
      worker.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:') +
        '/api/v2/test-devices/devices',
      { headers: { authorization: `Bearer ${token}` }, dispatcher: insecure },
    )

  before(async () => {
    dir = root()
    c = await cluster(dir)
    const master = c.master.master!
    person = (
      await master.people.create(localOperator, {
        username: 'devon',
        name: 'Devon',
        role: 'developer',
      })
    ).id
    const creator: Actor = {
      role: 'developer',
      accountId: person,
      label: `account:${person}`,
    }
    listed = master.keys.create(creator, {
      name: 'listed key name',
      role: 'developer',
      permissions: ['testDevices.read'],
    })
    // Secrets the host keeps, which no worker may see, and the three areas it may.
    const put = master.database.db.prepare(
      'INSERT INTO settings(area,value,updated_at,updated_by) VALUES(?,?,0,?) ON CONFLICT(area) DO UPDATE SET value=excluded.value',
    )
    put.run(
      'signIn',
      JSON.stringify({
        methods: [
          {
            id: 'google',
            type: 'oidc',
            enabled: true,
            name: 'Google',
            issuer: 'https://accounts.google.com',
            clientId: 'gid',
            clientSecret: CLIENT_SECRET,
          },
        ],
      }),
      'test',
    )
    put.run(
      'storage',
      JSON.stringify({
        kind: 's3',
        bucket: 'b',
        region: 'r',
        accessKeyId: 'AKIA',
        secretAccessKey: S3_SECRET,
      }),
      'test',
    )
    put.run(
      'master',
      JSON.stringify({ origin: 'https://m.example.test' }),
      'test',
    )
    put.run(
      'host',
      JSON.stringify({ origin: 'https://h.example.test' }),
      'test',
    )
    await master.settings.set(localOperator, 'cluster', {
      offlineGraceHours: 48,
    })
    worker = await c.startWorker({ name: 'w1' })
    await c.until(() => replicaOf(dir, 'w1').revision > 0, 10_000, 'the sync')
    // Every event the master sends the worker, as it sends it.
    const link = master.registry.link(c.fingerprint('w1')) as Link
    const send = link.event.bind(link)
    link.event = (method: string, params?: unknown): void => {
      if (method === WORKER_AUTH_EVENT) events.push(params)
      send(method, params)
    }
  })
  after(async () => {
    await c?.close()
  })

  it('snapshots live keys with their lists, accounts’ roles and states, and only the cluster, master and host settings', () => {
    const master = c.master.master!
    const snapshot = master.workerAuth.snapshot()
    assert.equal(snapshot.kind, 'snapshot')
    if (snapshot.kind !== 'snapshot') return
    assert.equal(snapshot.revision, master.changes.revision())
    assert.deepEqual(Object.keys(snapshot.entities), [
      'key',
      'workerAccount',
      'setting',
    ])
    const key = snapshot.entities.key!.find(
      (value) => value.row.id === listed.id,
    )
    assert.deepEqual(Object.keys(key!.row).sort(), [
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
    assert.equal(key!.row.permissions, '["testDevices.read"]')
    assert.equal(key!.row.creator, person)
    assert.deepEqual(
      snapshot.entities.workerAccount!.map((value) => Object.keys(value.row)),
      snapshot.entities.workerAccount!.map(() => [
        'id',
        'role',
        'disabled',
        'removed_at',
        'name',
      ]),
    )
    // Each account's name, for the worker's page: its display name, else its username.
    assert(
      snapshot.entities.workerAccount!.some(
        (value) => value.row.id === person && value.row.name === 'Devon',
      ),
    )
    assert(
      snapshot.entities.workerAccount!.some(
        (value) => value.row.id === person && value.row.role === 'developer',
      ),
    )
    assert.deepEqual(
      snapshot.entities.setting!.map((value) => value.row.area),
      ['cluster', 'master', 'host'],
    )
    const text = JSON.stringify(snapshot)
    const passwords = master.database.db
      .prepare('SELECT password FROM accounts WHERE password IS NOT NULL')
      .all() as Array<{ password: string }>
    assert(passwords.length > 0)
    for (const secret of [
      CLIENT_SECRET,
      S3_SECRET,
      listed.token,
      listed.token.split('.')[1]!,
      'listed key name',
      ...passwords.map((row) => row.password),
    ])
      assert(
        !text.includes(secret),
        'the snapshot holds a secret or a key name',
      )
    // No host sync carries the worker's accounts.
    assert.equal('workerAccount' in master.changes.entities, false)
    const hostSnapshot = master.changes.snapshot()
    assert(hostSnapshot.kind === 'snapshot')
    assert.equal('workerAccount' in hostSnapshot.entities, false)
  })

  it('on link up the worker syncs with its web address, which the master keeps, and stores lists without names', () => {
    const master = c.master.master!
    assert.deepEqual(master.workerAuth.web(c.fingerprint('w1')), {
      url: worker.web!.url,
      pin: worker.web!.certificate!.pin,
    })
    const replica = replicaOf(dir, 'w1')
    const row = replica.keys.find((key) => key.id === listed.id)!
    assert.equal(row.permissions, '["testDevices.read"]')
    assert.equal('name' in row, false)
    assert.match(String(row.hash), /^[a-f0-9]{64}$/)
    assert.deepEqual(replica.settings.cluster, { offlineGraceHours: 48 })
    assert.deepEqual(Object.keys(replica.settings).sort(), [
      'cluster',
      'host',
      'master',
    ])
  })

  it('pushes a new key, a revocation, a disabled creator and a grace change within the debounce, never a secret', async () => {
    const master = c.master.master!
    const made = master.keys.create(localOperator, {
      name: 'pushed',
      role: 'tester',
    })
    await c.until(
      () => replicaOf(dir, 'w1').keys.some((key) => key.id === made.id),
      2000,
      'the new key',
    )
    assert.notEqual((await devices(made.token)).status, 401)
    master.keys.revoke(localOperator, made.id)
    await c.until(
      () => !replicaOf(dir, 'w1').keys.some((key) => key.id === made.id),
      2000,
      'the revocation',
    )
    assert.equal((await devices(made.token)).status, 401)
    assert.notEqual((await devices(listed.token)).status, 403)
    await master.people.update(localOperator, person, { disabled: true })
    await c.until(
      () =>
        replicaOf(dir, 'w1').accounts.find((row) => row.id === person)
          ?.disabled === 1,
      2000,
      'the disabled creator',
    )
    const refused = await devices(listed.token)
    assert.equal(refused.status, 403)
    assert.deepEqual(await refused.json(), {
      error: 'The key’s owner is disabled',
    })
    await master.settings.set(localOperator, 'cluster', {
      offlineGraceHours: 12,
    })
    await c.until(
      () =>
        (
          replicaOf(dir, 'w1').settings.cluster as
            | { offlineGraceHours: number }
            | undefined
        )?.offlineGraceHours === 12,
      2000,
      'the grace change',
    )
    assert(events.length >= 4)
    for (const event of events) {
      assert.equal((event as Sync).kind, 'snapshot')
      const text = JSON.stringify(event)
      assert(!text.includes(CLIENT_SECRET))
      assert(!text.includes(S3_SECRET))
    }
  })

  it('answers worker.sync to workers only, and no longer answers testDevices.authenticate', async () => {
    const host = await c.startHost('h1')
    const hostLink = host.links!.current()!
    await assert.rejects(
      hostLink.request('worker.sync', { revision: 0 }),
      (error: LinkError) => error.code === 'not_allowed',
    )
    await assert.rejects(
      hostLink.request('worker.syncPage', { token: 'x', index: 1 }),
      (error: LinkError) => error.code === 'not_allowed',
    )
    const workerLink = worker.links!.current()!
    await assert.rejects(
      workerLink.request('testDevices.authenticate', { token: listed.token }),
      (error: LinkError) => error.code === 'not_allowed',
    )
    await assert.rejects(
      workerLink.request('worker.syncPage', { token: 'nope', index: 1 }),
      (error: LinkError) => error.code === 'refused',
    )
  })

  it('closes the link of a worker a push could not reach, or when no snapshot could be made, and the worker re-syncs', async () => {
    const master = c.master.master!
    const auth = master.workerAuth
    const linkOf = async (): Promise<Link> =>
      await c.until(
        () => {
          const link = master.registry.link(c.fingerprint('w1'))
          return link != null && !link.closed ? link : undefined
        },
        20_000,
        'the worker’s link',
      )
    // The event cannot be sent.
    const first = await linkOf()
    first.event = (): void => {
      throw new Error('send failed')
    }
    const sent = master.keys.create(localOperator, {
      name: 'after a failed send',
      role: 'tester',
    })
    await c.until(() => first.closed, 2000, 'the closed link')
    await c.until(
      () => replicaOf(dir, 'w1').keys.some((key) => key.id === sent.id),
      20_000,
      'the re-sync after a failed send',
    )
    // The snapshot cannot be made, once. The worker has synced on its new link.
    const second = await linkOf()
    const snapshot = auth.snapshot.bind(auth)
    auth.snapshot = (): Sync => {
      auth.snapshot = snapshot
      throw new Error('no snapshot')
    }
    const made = master.keys.create(localOperator, {
      name: 'after a failed snapshot',
      role: 'tester',
    })
    await c.until(() => second.closed, 2000, 'the closed link')
    await c.until(
      () => replicaOf(dir, 'w1').keys.some((key) => key.id === made.id),
      20_000,
      'the re-sync after a failed snapshot',
    )
  })

  it('forgets a worker’s web address when its link closes, and keeps the one it reports on the next link', async () => {
    const auth = c.master.master!.workerAuth
    const fingerprint = c.fingerprint('w1')
    await c.until(() => auth.web(fingerprint), 10_000, 'the address')
    await c.drop('w1', 0, async () => {
      assert.equal(auth.web(fingerprint), undefined)
    })
    await c.until(() => auth.web(fingerprint), 10_000, 'the re-sync')
    assert.deepEqual(auth.web(fingerprint), {
      url: worker.web!.url,
      pin: worker.web!.certificate!.pin,
    })
  })
})

describe('a worker’s key replica larger than a page', function () {
  this.timeout(120_000)
  let c: Cluster
  let dir: string

  before(async () => {
    dir = root()
    c = await cluster(dir, { masterOptions: { syncPageBytes: 1500 } })
    for (let i = 0; i < 12; i++)
      c.master.master!.keys.create(localOperator, {
        name: `k${i}`,
        role: 'developer',
      })
  })
  after(async () => {
    await c?.close()
  })

  it('pages the opening sync, and a push too large for a page closes the link for a full sync', async () => {
    const master = c.master.master!
    assert(syncPages(master.workerAuth.snapshot(), 1500).length > 1)
    const worker = await c.startWorker({
      name: 'w2',
      webOrigin: 'https://w2.example.test',
    })
    await c.until(() => replicaOf(dir, 'w2').revision > 0, 10_000, 'the sync')
    // A worker that names its public origin reports it, not its listener;
    // a push that closes the link forgets it until the next link's sync.
    await c.until(
      () => master.workerAuth.web(c.fingerprint('w2')),
      10_000,
      'the address',
    )
    assert.deepEqual(master.workerAuth.web(c.fingerprint('w2')), {
      url: 'https://w2.example.test',
      pin: worker.web!.certificate!.pin,
    })
    const live = (
      master.database.db
        .prepare('SELECT COUNT(*) n FROM api_keys WHERE revoked=0')
        .get() as { n: number }
    ).n
    assert.equal(replicaOf(dir, 'w2').keys.length, live)
    const first = await c.until(
      () => worker.links!.current(),
      10_000,
      'the link',
    )
    const made = master.keys.create(localOperator, {
      name: 'late',
      role: 'developer',
    })
    await c.until(
      () => replicaOf(dir, 'w2').keys.some((key) => key.id === made.id),
      20_000,
      'the full sync',
    )
    // Only a full sync can bring it: the push did not fit a page.
    assert.equal(first.closed, true)
  })
})
