import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import type { Link } from '../link/link.js'
import type { Projected, Sync } from '../master/changes.js'
import { Journal } from './journal.js'
import {
  AuthRefused,
  AuthReplica,
  notReachedFor,
  ReplicaLink,
  WAITING_FOR_MASTER,
} from './authReplica.js'

const HOUR = 3_600_000

/** A fresh `mason_v1_` token and its stored row. */
function makeKey(
  fields: Partial<{
    role: string
    permissions: string[]
    creator: number
    expires_at: number
    projects: string[]
  }> = {},
): { token: string; id: string; row: Projected } {
  const id = randomBytes(16).toString('hex')
  const token = `mason_v1_${id}.${randomBytes(32).toString('base64url').slice(0, 43)}`
  return {
    token,
    id,
    row: {
      row: {
        id,
        hash: createHash('sha256').update(token).digest('hex'),
        role: fields.role ?? 'developer',
        projects: JSON.stringify(fields.projects ?? []),
        branches: '[]',
        format: 'v1',
        creator: fields.creator ?? null,
        expires_at: fields.expires_at ?? null,
        permissions:
          fields.permissions == null
            ? null
            : JSON.stringify(fields.permissions),
      },
    },
  }
}

const account = (
  id: number,
  role: string,
  disabled = 0,
  removed_at: number | null = null,
): Projected => ({ row: { id, role, disabled, removed_at } })

const setting = (area: string, value: unknown): Projected => ({
  row: { area, value: JSON.stringify(value) },
})

const snapshot = (
  revision: number,
  entities: Record<string, Projected[]>,
): Sync => ({ kind: 'snapshot', revision, entities })

/** A replica over an in-memory worker.sqlite, on a clock the test moves. */
function replica(): {
  db: DatabaseSync
  replica: AuthReplica
  clock: { now: number }
} {
  const db = new DatabaseSync(':memory:')
  new Journal(db)
  const clock = { now: 1_800_000_000_000 }
  return { db, replica: new AuthReplica(db, { now: () => clock.now }), clock }
}

const refusal = (
  run: () => unknown,
): { status: number; message: string } | undefined => {
  try {
    run()
  } catch (error) {
    assert(error instanceof AuthRefused, String(error))
    return { status: error.status, message: error.message }
  }
  return undefined
}

describe('the worker’s key replica', () => {
  it('worker.sqlite at schema 1, with runs, migrates to 3 and keeps them; 4 is refused', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`
      CREATE TABLE runs (
        key TEXT PRIMARY KEY, kind TEXT NOT NULL, assignment TEXT NOT NULL,
        status TEXT NOT NULL, result TEXT, seq INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL, finished INTEGER
      ) STRICT;
      CREATE TABLE records (
        key TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(key, seq)
      ) STRICT;
      CREATE TABLE uploads (
        key TEXT NOT NULL, name TEXT NOT NULL, file TEXT NOT NULL, PRIMARY KEY(key, name)
      ) STRICT;
      CREATE TABLE state (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      PRAGMA user_version = 1;
    `)
    db.prepare(
      "INSERT INTO runs(key,kind,assignment,status,created) VALUES('r1','stage','{}','running',1)",
    ).run()
    const journal = new Journal(db)
    assert.equal(
      (db.prepare('PRAGMA user_version').get() as { user_version: number })
        .user_version,
      3,
    )
    assert.deepEqual(
      journal.runs().map((run) => run.key),
      ['r1'],
    )
    const tables = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'auth_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name)
    assert.deepEqual(tables, [
      'auth_accounts',
      'auth_keys',
      'auth_meta',
      'auth_settings',
    ])
    // Opening it again changes nothing.
    new Journal(db)
    assert.deepEqual(
      journal.runs().map((run) => run.key),
      ['r1'],
    )
    const newer = new DatabaseSync(':memory:')
    newer.exec('PRAGMA user_version = 4')
    assert.throws(
      () => new Journal(newer),
      /worker\.sqlite belongs to a newer Mason version/,
    )
  })

  it('keeps each account’s name, and the next sync fills it in an upgraded file', () => {
    const { db, replica: r } = replica()
    db.prepare(
      'INSERT INTO auth_accounts(id,role,disabled,removed_at) VALUES(7,?,0,NULL)',
    ).run('developer')
    assert.equal(r.account(7)?.name, undefined)
    r.apply(
      snapshot(2, {
        key: [],
        workerAccount: [
          {
            row: {
              id: 7,
              role: 'developer',
              disabled: 0,
              removed_at: null,
              name: 'Devon',
            },
          },
          {
            row: {
              id: 8,
              role: 'tester',
              disabled: 0,
              removed_at: null,
              name: '',
            },
          },
          account(9, 'manager'),
        ],
        setting: [],
      }),
    )
    assert.deepEqual(r.account(7), {
      role: 'developer',
      disabled: false,
      removed: false,
      name: 'Devon',
    })
    assert.equal(r.account(8)?.name, undefined)
    assert.equal(r.account(9)?.name, undefined)
  })

  it('applies a snapshot whole, and decides keys by the host’s rule', () => {
    const { db, replica: r, clock } = replica()
    const listed = makeKey({ permissions: ['testDevices.read'], creator: 2 })
    const plain = makeKey({ role: 'admin', creator: 3 })
    const expired = makeKey({ expires_at: clock.now - 1 })
    const orphan = makeKey({ creator: 9 })
    const gone = makeKey({ creator: 4 })
    const scoped = makeKey({ projects: ['fixture'] })
    const builder = createHash('sha256').update('b').digest('hex')
    const builderKey: Projected = {
      row: {
        ...makeKey().row.row,
        id: 'builder1',
        hash: createHash('sha256').update(builder).digest('hex'),
        format: 'builder',
      },
    }
    // Before the first sync, every credential waits for the master.
    assert.deepEqual(
      refusal(() => r.assertFresh(true)),
      { status: 503, message: WAITING_FOR_MASTER },
    )
    assert.equal(r.revision(), 0)
    r.apply(
      snapshot(7, {
        key: [
          listed.row,
          plain.row,
          expired.row,
          orphan.row,
          gone.row,
          scoped.row,
          builderKey,
        ],
        workerAccount: [
          account(2, 'developer'),
          account(3, 'developer'),
          account(4, 'developer', 1, clock.now),
        ],
        setting: [
          setting('cluster', { offlineGraceHours: 5 }),
          setting('master', { origin: 'https://m.example.test' }),
          setting('host', { origin: 'https://h.example.test' }),
          setting('signIn', { methods: [] }),
        ],
      }),
    )
    assert.equal(r.revision(), 7)
    assert.equal(r.syncedAt(), clock.now)
    assert.equal(r.contactAt(), clock.now)
    assert.equal(r.graceHours(), 5)
    assert.deepEqual(r.setting('master'), { origin: 'https://m.example.test' })
    // Only the three areas are kept.
    assert.deepEqual(
      (
        db
          .prepare('SELECT area FROM auth_settings ORDER BY area')
          .all() as Array<{
          area: string
        }>
      ).map((row) => row.area),
      ['cluster', 'host', 'master'],
    )
    r.assertFresh(true)
    // A valid key is an actor with its list.
    assert.deepEqual(JSON.parse(JSON.stringify(r.authenticate(listed.token))), {
      role: 'developer',
      keyId: listed.id,
      label: `key:${listed.id}`,
      scopes: { projects: [], branches: [] },
      creator: 2,
      permissions: ['testDevices.read'],
    })
    // Capped at its creator's current role.
    assert.equal(r.authenticate(plain.token).role, 'developer')
    assert.equal(r.authenticate(plain.token).permissions, undefined)
    assert.deepEqual(r.authenticate(scoped.token).scopes, {
      projects: ['fixture'],
      branches: [],
    })
    assert.equal(r.authenticate(builder).keyId, 'builder1')
    // Unknown, expired, wrong secret, malformed: 401, one sentence.
    const unknown = { status: 401, message: 'An API key is required' }
    for (const token of [
      makeKey().token,
      expired.token,
      listed.token.slice(0, -1) + (listed.token.endsWith('A') ? 'B' : 'A'),
      'nonsense',
      createHash('sha256').update('other').digest('hex'),
    ])
      assert.deepEqual(
        refusal(() => r.authenticate(token)),
        unknown,
        token,
      )
    // A creator unknown to the replica, or removed: 403.
    for (const key of [orphan, gone])
      assert.deepEqual(
        refusal(() => r.authenticate(key.token)),
        { status: 403, message: 'The key’s owner is disabled' },
      )
    // A later snapshot replaces the whole set: a revoked key is absent.
    r.apply(
      snapshot(8, {
        key: [plain.row],
        workerAccount: [account(3, 'developer', 1)],
        setting: [],
      }),
    )
    assert.deepEqual(
      refusal(() => r.authenticate(listed.token)),
      unknown,
    )
    assert.equal(refusal(() => r.authenticate(plain.token))?.status, 403)
    assert.equal(r.graceHours(), 72)
    assert.throws(
      () => r.apply({ kind: 'changes', revision: 9, changes: [] }),
      /whole snapshots/,
    )
    assert.equal(r.revision(), 8)
  })

  it('honours the replica for the grace after the last contact, then answers 503', () => {
    const { replica: r, clock } = replica()
    const key = makeKey()
    r.apply(snapshot(3, { key: [key.row], workerAccount: [], setting: [] }))
    const t = clock.now
    assert.equal(r.honouredUntil(), t + 72 * HOUR)
    assert.deepEqual(r.freshness(false), { state: 'ok' })
    clock.now = t + 71 * HOUR + 59 * 60_000
    r.assertFresh(false)
    assert.equal(r.authenticate(key.token).keyId, key.id)
    clock.now = t + 72 * HOUR
    assert.deepEqual(r.freshness(false), {
      state: 'offlineGraceOver',
      hours: 72,
    })
    assert.deepEqual(
      refusal(() => r.assertFresh(false)),
      { status: 503, message: notReachedFor(72) },
    )
    assert.equal(
      notReachedFor(73),
      'This worker has not reached its master for 73 hours',
    )
    // A link that is up but has had no sync applied on it does not make
    // the replica current: the grace still runs from the last contact.
    assert.equal(r.freshness(true).state, 'offlineGraceOver')
    assert.equal(r.nodeState(true), 'offlineGraceOver')
    // Once a sync is applied on the link that is up, it is current.
    r.setCurrent(true)
    assert.deepEqual(r.freshness(true), { state: 'ok' })
    assert.equal(r.nodeState(true), 'ok')
    assert.equal(r.nodeState(false), 'offlineGraceOver')
    r.setCurrent(false)
    r.touch()
    assert.equal(r.nodeState(false), 'waitingForMaster')
    assert.deepEqual(r.freshness(false), { state: 'ok' })
    // A cluster change moves the grace.
    r.apply(
      snapshot(4, {
        key: [key.row],
        workerAccount: [],
        setting: [setting('cluster', { offlineGraceHours: 1 })],
      }),
    )
    clock.now += HOUR
    assert.equal(r.freshness(false).state, 'offlineGraceOver')
  })

  it('has synced once a snapshot is applied, even at the master’s revision 0 after a compaction', () => {
    const { replica: r } = replica()
    const key = makeKey()
    assert.equal(r.nodeState(true), 'waitingForMaster')
    r.apply(snapshot(0, { key: [key.row], workerAccount: [], setting: [] }))
    assert.equal(r.revision(), 0)
    r.setCurrent(true)
    assert.deepEqual(r.freshness(true), { state: 'ok' })
    assert.deepEqual(r.freshness(false), { state: 'ok' })
    assert.equal(r.nodeState(true), 'ok')
    assert.equal(r.authenticate(key.token).keyId, key.id)
  })

  it('drops a permission name it does not know, which only narrows the list', () => {
    const { replica: r } = replica()
    const newer = makeKey({ permissions: ['testDevices.read', 'some.future'] })
    const unknownOnly = makeKey({ permissions: ['some.future'] })
    r.apply(
      snapshot(2, {
        key: [newer.row, unknownOnly.row],
        workerAccount: [],
        setting: [],
      }),
    )
    assert.deepEqual(r.authenticate(newer.token).permissions, [
      'testDevices.read',
    ])
    assert.deepEqual(r.authenticate(unknownOnly.token).permissions, [])
  })
})

/** A link stand-in: answers requests from `answer`, records events, and closes. */
class FakeLink extends EventEmitter {
  closed = false
  readonly asked: Array<{ method: string; params: unknown }> = []
  constructor(
    private readonly answer: (method: string, params: unknown) => unknown,
  ) {
    super()
  }
  async request(method: string, params: unknown): Promise<unknown> {
    this.asked.push({ method, params })
    return await Promise.resolve(this.answer(method, params))
  }
  close(): void {
    this.closed = true
    this.emit('close')
  }
}

const tick = async (ms = 0): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, ms))

describe('the worker’s key replica over its link', () => {
  it('syncs on link up with its web address, pages, keeps contact, and says until when it honours keys', async () => {
    const { replica: r, clock } = replica()
    const key = makeKey()
    const pages: Sync[] = [
      {
        kind: 'snapshot',
        revision: 5,
        entities: { key: [key.row], workerAccount: [], setting: [] },
        page: { token: 'p', count: 3 },
      },
      {
        kind: 'snapshot',
        revision: 5,
        entities: { workerAccount: [account(1, 'admin')] },
      },
      {
        kind: 'snapshot',
        revision: 5,
        entities: {
          setting: [setting('cluster', { offlineGraceHours: 2 })],
        },
      },
    ]
    const link = new FakeLink((method, params) =>
      method === 'worker.sync'
        ? pages[0]
        : pages[(params as { index: number }).index],
    )
    let current: FakeLink | undefined = link
    const lines: string[] = []
    const sync = new ReplicaLink(r, {
      link: (): Link => current as unknown as Link,
      web: (): { url: string; pin: string } => ({
        url: 'https://w.example.test:9320',
        pin: 'sha256/x',
      }),
      log: (line): void => {
        lines.push(line)
      },
      contactMs: 20,
    })
    sync.connected(link as unknown as Link)
    await tick(5)
    assert.deepEqual(link.asked, [
      {
        method: 'worker.sync',
        params: {
          revision: 0,
          web: { url: 'https://w.example.test:9320', pin: 'sha256/x' },
        },
      },
      { method: 'worker.syncPage', params: { token: 'p', index: 1 } },
      { method: 'worker.syncPage', params: { token: 'p', index: 2 } },
    ])
    assert.equal(r.revision(), 5)
    assert.equal(r.nodeState(true), 'ok')
    assert.equal(r.graceHours(), 2)
    assert.equal(r.authenticate(key.token).keyId, key.id)
    // The contact timer moves contact_at while the link is up.
    const before = r.contactAt()!
    clock.now += 30_000
    await tick(50)
    assert.equal(r.contactAt(), before + 30_000)
    // A push replaces the set.
    const pushed = makeKey()
    sync.methods().events!.workerAuth!(
      snapshot(6, { key: [pushed.row], workerAccount: [], setting: [] }),
      link as unknown as Link,
    )
    assert.equal(r.revision(), 6)
    assert.equal(r.authenticate(pushed.token).keyId, pushed.id)
    // Pushes from a link that is not the current one, or not snapshots, are ignored.
    const stale = new FakeLink(() => undefined)
    sync.methods().events!.workerAuth!(
      snapshot(9, { key: [], workerAccount: [], setting: [] }),
      stale as unknown as Link,
    )
    sync.methods().events!.workerAuth!(
      { kind: 'changes', revision: 9, changes: [] },
      link as unknown as Link,
    )
    assert.equal(r.revision(), 6)
    // Closing records contact and the honoured time.
    current = undefined
    clock.now += 1000
    link.close()
    assert.equal(r.contactAt(), clock.now)
    assert.deepEqual(lines, [
      `Honouring cached keys until ${new Date(clock.now + 72 * HOUR).toISOString()}`,
    ])
    const contact = r.contactAt()
    clock.now += 60_000
    await tick(50)
    assert.equal(r.contactAt(), contact)
    sync.stop()
  })

  it('queues a push that arrives during the opening sync, and retries a failed sync on the same link', async () => {
    const { replica: r } = replica()
    const first = makeKey()
    const second = makeKey()
    let release: (() => void) | undefined
    let fail = true
    const link = new FakeLink(async () => {
      if (fail) {
        fail = false
        throw new Error('boom')
      }
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return snapshot(3, { key: [first.row], workerAccount: [], setting: [] })
    })
    const lines: string[] = []
    const sync = new ReplicaLink(r, {
      link: (): Link => link as unknown as Link,
      log: (line): void => {
        lines.push(line)
      },
      retryMs: (): number => 1,
    })
    sync.connected(link as unknown as Link)
    await tick(20)
    assert.deepEqual(lines, ['Key sync with the master failed: boom'])
    assert(release != null)
    // A push while the sync is in flight waits for it, and wins when newer.
    sync.methods().events!.workerAuth!(
      snapshot(2, { key: [], workerAccount: [], setting: [] }),
      link as unknown as Link,
    )
    sync.methods().events!.workerAuth!(
      snapshot(4, { key: [second.row], workerAccount: [], setting: [] }),
      link as unknown as Link,
    )
    assert.equal(r.revision(), 0)
    release()
    await tick(5)
    assert.equal(r.revision(), 4)
    assert.equal(r.authenticate(second.token).keyId, second.id)
    assert.equal(link.asked.length, 2)
    sync.stop()
  })

  it('drops a push queued on a link that closes: the next link’s sync is not overlaid with it, even at a lower revision', async () => {
    const { replica: r } = replica()
    const revoked = makeKey()
    const kept = makeKey()
    const releases: Array<() => void> = []
    const hang = async (answer: Sync): Promise<Sync> => {
      await new Promise<void>((resolve) => {
        releases.push(resolve)
      })
      return answer
    }
    // Link A's opening sync never answers before A closes.
    const a = new FakeLink(
      async () =>
        await hang(
          snapshot(5, { key: [revoked.row], workerAccount: [], setting: [] }),
        ),
    )
    // Link B's master compacted its change log: its snapshot is at revision 0.
    const b = new FakeLink(
      async () =>
        await hang(
          snapshot(0, { key: [kept.row], workerAccount: [], setting: [] }),
        ),
    )
    let current: FakeLink = a
    const sync = new ReplicaLink(r, {
      link: (): Link => current as unknown as Link,
      log: (): void => {},
    })
    sync.connected(a as unknown as Link)
    await tick(5)
    sync.methods().events!.workerAuth!(
      snapshot(5, { key: [revoked.row], workerAccount: [], setting: [] }),
      a as unknown as Link,
    )
    current = b
    a.close()
    sync.connected(b as unknown as Link)
    await tick(5)
    // A push on B during B's own sync still waits for it and applies.
    sync.methods().events!.workerAuth!(
      snapshot(1, { key: [kept.row], workerAccount: [], setting: [] }),
      b as unknown as Link,
    )
    releases[1]!()
    await tick(5)
    releases[0]!()
    await tick(5)
    assert.equal(r.revision(), 1)
    assert.equal(r.nodeState(true), 'ok')
    assert.equal(r.authenticate(kept.token).keyId, kept.id)
    assert.equal(refusal(() => r.authenticate(revoked.token))?.status, 401)
    sync.stop()
  })

  it('a push it cannot apply makes the replica stale on that link: no contact, the grace runs, and a whole sync brings it back', async () => {
    const { replica: r, clock } = replica()
    const revoked = makeKey()
    const kept = makeKey()
    const settings = [setting('cluster', { offlineGraceHours: 1 })]
    let answer: () => Promise<Sync> = async () =>
      await Promise.resolve(
        snapshot(3, {
          key: [revoked.row, kept.row],
          workerAccount: [],
          setting: settings,
        }),
      )
    const link = new FakeLink(async () => await answer())
    const lines: string[] = []
    const sync = new ReplicaLink(r, {
      link: (): Link => link as unknown as Link,
      log: (line): void => {
        lines.push(line)
      },
      contactMs: 5,
    })
    sync.connected(link as unknown as Link)
    await tick(5)
    assert.equal(r.nodeState(true), 'ok')
    assert.equal(r.authenticate(revoked.token).keyId, revoked.id)
    // The master revokes a key; the push carrying it cannot be applied,
    // and the whole sync that follows on the same link waits.
    let release: (() => void) | undefined
    answer = async (): Promise<Sync> => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return snapshot(5, {
        key: [kept.row],
        workerAccount: [],
        setting: settings,
      })
    }
    const contact = r.contactAt()!
    sync.methods().events!.workerAuth!(
      { kind: 'snapshot', revision: 4 } as unknown as Sync,
      link as unknown as Link,
    )
    assert.equal(lines.length, 1)
    assert.match(lines[0]!, /^A key push could not be applied: /)
    assert.equal(r.revision(), 3)
    assert.equal(link.asked.length, 2)
    assert(release != null)
    // Stale with the link up: not current, and the contact timer stops.
    assert.equal(r.nodeState(true), 'waitingForMaster')
    clock.now += 30 * 60_000
    await tick(30)
    assert.equal(r.contactAt(), contact)
    // The grace runs from the last contact: past it, 503 with the link up.
    clock.now = contact + HOUR
    assert.deepEqual(
      refusal(() => r.assertFresh(true)),
      { status: 503, message: notReachedFor(1) },
    )
    // The sync applies the revocation, and the replica is current again.
    release()
    await tick(5)
    assert.equal(r.revision(), 5)
    assert.equal(r.nodeState(true), 'ok')
    assert.equal(r.contactAt(), clock.now)
    assert.deepEqual(
      refusal(() => r.authenticate(revoked.token)),
      {
        status: 401,
        message: 'An API key is required',
      },
    )
    assert.equal(r.authenticate(kept.token).keyId, kept.id)
    sync.stop()
  })

  it('a link whose sync keeps failing is no contact: the grace runs from the last applied sync', async () => {
    const { replica: r, clock } = replica()
    const key = makeKey()
    r.apply(
      snapshot(3, {
        key: [key.row],
        workerAccount: [],
        setting: [setting('cluster', { offlineGraceHours: 1 })],
      }),
    )
    const synced = clock.now
    clock.now += 30 * 60_000
    const link = new FakeLink(() => {
      throw new Error('master error')
    })
    const lines: string[] = []
    const sync = new ReplicaLink(r, {
      link: (): Link => link as unknown as Link,
      log: (line): void => {
        lines.push(line)
      },
      contactMs: 5,
      retryMs: (): number => 5,
    })
    sync.connected(link as unknown as Link)
    await tick(60)
    // It retries on the same link, and neither link up nor the contact
    // timer moves contact_at.
    assert(link.asked.length > 1, String(link.asked.length))
    assert.equal(r.contactAt(), synced)
    assert.deepEqual(r.freshness(true), { state: 'ok' })
    assert.equal(r.nodeState(true), 'waitingForMaster')
    clock.now = synced + HOUR
    assert.deepEqual(
      refusal(() => r.assertFresh(true)),
      { status: 503, message: notReachedFor(1) },
    )
    // Its close records no contact either.
    link.close()
    assert.equal(r.contactAt(), synced)
    sync.stop()
  })
})
