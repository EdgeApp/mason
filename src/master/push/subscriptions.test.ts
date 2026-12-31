import assert from 'node:assert/strict'
import { createECDH, ECDH } from 'node:crypto'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import { clientPasswordHash } from '../../auth/passwordKdf.js'
import {
  clientParameters,
  DEFAULT_PASSWORD_COSTS,
  type ArgonParameters,
} from '../../auth/passwordProtocol.js'
import type { PushSubscriptionRequest } from '../../shared/api/push.js'
import { FakePushService } from '../../test/fakePushService.js'
import { MasterAuth, sessionActor } from '../auth.js'
import { MasterDatabase } from '../database.js'
import { People } from '../people.js'
import { localOperator } from '../roles.js'
import { Settings } from '../settings.js'
import {
  asSubscription,
  DELIVERY_MS,
  PUSH_AREA,
  PushSubscriptions,
  shortId,
  SUBSCRIPTION_MS,
  subscriptionId,
  SUBSCRIPTIONS_MAX,
  webPushArea,
  type Subscriber,
  EndpointGone,
} from './subscriptions.js'

const DAY = 24 * 60 * 60 * 1000
const service = new FakePushService()

interface Rig {
  clock: { now: number }
  database: MasterDatabase
  settings: Settings
  auth: MasterAuth
  people: People
  push: PushSubscriptions
}
function rig(db = new DatabaseSync(':memory:')): Rig {
  const clock = { now: Date.UTC(2026, 11, 2, 12) }
  const database = new MasterDatabase(db, () => clock.now)
  const settings = new Settings(database)
  settings.register(PUSH_AREA, webPushArea)
  return {
    clock,
    database,
    settings,
    auth: new MasterAuth(database),
    people: new People(database),
    push: new PushSubscriptions(database, settings, {
      services: [service.origin],
    }),
  }
}
/** A person, and a session of theirs as the routes see it. */
async function person(
  r: Rig,
  username: string,
  role = 'manager',
): Promise<Subscriber & { token: string }> {
  const { id } = await r.people.create(localOperator, {
    name: username,
    username,
    role,
    emails: [`${username}@example.test`],
  })
  return signedIn(r, id)
}
function signedIn(r: Rig, id: number): Subscriber & { token: string } {
  const { token, session } = r.auth.start(id, '127.0.0.1')
  return {
    token,
    actor: sessionActor(session),
    accountId: id,
    session: session.id,
  }
}
interface Row {
  id: string
  account_id: number
  session: string
  endpoint: string
  p256dh: string
  created_at: number
  renewed_at: number
}
const rows = (r: Rig): Row[] =>
  r.database.db
    .prepare('SELECT * FROM push_subscriptions ORDER BY renewed_at,id')
    .all() as unknown as Row[]
const audits = (r: Rig): string[] =>
  r.database.db
    .prepare(
      "SELECT action,target,via FROM audit WHERE action LIKE 'push.%' OR action='webPush.create' ORDER BY rowid",
    )
    .all()
    .map((row) => `${row.action} ${row.target} by ${row.via}`)
const written = (r: Rig): number =>
  Number(r.database.db.prepare('SELECT total_changes() n').get()!.n)
const short = (browser: PushSubscriptionRequest): string =>
  shortId(subscriptionId(browser.endpoint))
/** What a subscription was sent, or is due. */
const delivery = (
  r: Rig,
  browser: PushSubscriptionRequest,
  occasion: string,
  state: string,
): void => {
  r.database.db
    .prepare(
      "INSERT INTO push_deliveries(subscription,notice,occasion,state,expires_at,created_at) VALUES(?,'cloudBudget',?,?,?,?)",
    )
    .run(
      subscriptionId(browser.endpoint),
      occasion,
      state,
      r.clock.now + 40 * DAY,
      r.clock.now,
    )
}
const deliveries = (r: Rig): string[] =>
  r.database.db
    .prepare('SELECT occasion,state FROM push_deliveries ORDER BY occasion')
    .all()
    .map((row) => `${row.occasion} ${row.state}`)

describe('The master’s push key', () => {
  it('U12 is made once, is a P-256 pair, and asks for its backup once', () => {
    const r = rig()
    let edits = 0
    r.database.edits.add(() => {
      edits++
    })
    const key = r.push.key()
    assert.deepEqual(r.push.key(), key)
    assert.equal(edits, 1)
    assert.deepEqual(audits(r), ['webPush.create webPush by master'])
    const pair = createECDH('prime256v1')
    pair.setPrivateKey(key.privateKey, 'base64url')
    assert.equal(pair.getPublicKey('base64url'), key.publicKey)
  })

  it('U12 stays the one another connection made between the look and the write', () => {
    const file = path.join(
      mkdtempSync(
        path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'push-key-'),
      ),
      'master.sqlite',
    )
    const one = rig(new DatabaseSync(file))
    const two = rig(new DatabaseSync(file))
    let edits = 0
    one.database.edits.add(() => {
      edits++
    })
    // The other master's request lands just before this one's transaction.
    const transaction = one.database.transaction.bind(one.database)
    let theirs: unknown
    one.database.transaction = <T>(body: () => T): T => {
      theirs ??= two.push.key()
      return transaction(body)
    }
    assert.deepEqual(one.push.key(), theirs)
    assert.equal(edits, 0)
    assert.deepEqual(audits(one), ['webPush.create webPush by master'])
    one.database.db.close()
    two.database.db.close()
  })

  it('U12 shows in the settings only that it is set, and no write changes it', async () => {
    const r = rig()
    assert.deepEqual(r.settings.get(localOperator, PUSH_AREA), {
      privateKey: { set: false },
    })
    const key = r.push.key()
    assert.deepEqual(r.settings.get(localOperator, PUSH_AREA), {
      publicKey: key.publicKey,
      privateKey: { set: true },
    })
    for (const value of [{}, key, { privateKey: { keep: true } }])
      await assert.rejects(
        r.settings.set(localOperator, PUSH_AREA, value),
        /^Error: The master makes its push key$/,
      )
    assert.deepEqual(r.push.key(), key)
  })
})

describe('Push subscriptions', function () {
  this.timeout(60_000)

  it('U12 one put again writes nothing for a day, then or with anything new is renewed', async () => {
    const r = rig()
    const ann = await person(r, 'ann')
    const browser = service.subscribe()
    // Turning one on or off is no settings edit: it starts no backup.
    let edits = 0
    r.database.edits.add(() => {
      edits++
    })
    r.push.put(ann, browser)
    const [first] = rows(r)
    assert.deepEqual(
      { ...first },
      {
        id: subscriptionId(browser.endpoint),
        account_id: ann.accountId,
        session: ann.session,
        endpoint: browser.endpoint,
        ...browser.keys,
        created_at: r.clock.now,
        renewed_at: r.clock.now,
      },
    )
    const before = written(r)
    r.clock.now += DAY
    r.push.put(ann, { ...browser, expirationTime: null })
    assert.equal(written(r), before)
    r.clock.now += 1
    r.push.put(ann, browser)
    assert.equal(rows(r)[0]!.renewed_at, r.clock.now)
    assert.equal(rows(r)[0]!.created_at, first!.created_at)
    // A new sign-in in the same browser, and new keys.
    const again = signedIn(r, ann.accountId)
    r.push.put(again, browser)
    assert.equal(rows(r)[0]!.session, again.session)
    const { keys } = service.subscribe()
    r.push.put(again, { endpoint: browser.endpoint, keys })
    assert.equal(rows(r)[0]!.p256dh, keys.p256dh)
    assert.equal(rows(r).length, 1)
    // Turned on once, renewed since.
    assert.deepEqual(audits(r), [
      `push.on ${ann.accountId} ${short(browser)} by account:${ann.accountId}`,
    ])
    r.push.remove(ann, browser)
    assert.equal(rows(r).length, 0)
    assert.equal(edits, 0)
  })

  it('U12 an endpoint its push service dropped is refused, and nothing is written; the account’s other browser is not', async () => {
    const r = rig()
    const ann = await person(r, 'ann')
    const bob = await person(r, 'bob')
    const [dead, other] = [service.subscribe(), service.subscribe()]
    delivery(r, dead, '2026-12:80', 'gone')
    // Later ones of the same browser do not hide it, nor do another's count.
    delivery(r, dead, '2026-12:95', 'passed')
    for (const state of ['sent', 'failed', 'unknown', 'passed'])
      delivery(r, other, `2026-11:${state}`, state)
    const before = written(r)
    for (const who of [ann, bob])
      assert.throws(
        () => r.push.put(who, dead),
        (error: Error) => {
          assert(error instanceof EndpointGone)
          assert(!error.message.includes(new URL(dead.endpoint).hostname))
          return true
        },
      )
    assert.equal(written(r), before)
    assert.equal(r.push.turnedOn, 0)
    assert.deepEqual([rows(r), audits(r)], [[], []])
    r.push.put(ann, other)
    assert.deepEqual(
      rows(r).map((row) => row.endpoint),
      [other.endpoint],
    )
    // It is forgotten with the rest of what was sent.
    r.clock.now += 62 * DAY
    r.push.prune()
    r.push.put(ann, dead)
    assert.equal(rows(r).length, 2)
  })

  it('U12 another person’s put takes the browser over, and only its own person ends it', async () => {
    const r = rig()
    const ann = await person(r, 'ann')
    const bob = await person(r, 'bob', 'admin')
    const browser = service.subscribe()
    r.push.put(ann, browser)
    r.push.put(bob, browser)
    assert.deepEqual(
      rows(r).map((row) => [row.account_id, row.session]),
      [[bob.accountId, bob.session]],
    )
    r.push.remove(ann, browser)
    r.push.remove(bob, service.subscribe())
    assert.equal(rows(r).length, 1)
    r.push.remove(bob, { endpoint: browser.endpoint })
    r.push.remove(bob, { endpoint: browser.endpoint })
    assert.deepEqual(rows(r), [])
    assert.deepEqual(audits(r).slice(1), [
      `push.on ${bob.accountId} ${short(browser)} by account:${bob.accountId}`,
      `push.off ${bob.accountId} ${short(browser)} by account:${bob.accountId}`,
    ])
    for (const value of [undefined, null, {}, { endpoint: 5 }])
      assert.throws(() => r.push.remove(bob, value), /at most 2048 characters/)
    assert.throws(
      () => r.push.remove(bob, { endpoint: 'x'.repeat(2049) }),
      /at most 2048 characters/,
    )
  })

  it('U12 an eleventh browser removes the one renewed longest ago, of that person alone', async () => {
    const r = rig()
    const ann = await person(r, 'ann')
    const bob = await person(r, 'bob')
    const other = service.subscribe()
    r.push.put(bob, other)
    const browsers = Array.from({ length: SUBSCRIPTIONS_MAX }, () =>
      service.subscribe(),
    )
    for (const browser of browsers) {
      r.clock.now += 1000
      r.push.put(ann, browser)
    }
    // The first is renewed, so the second is the oldest.
    r.clock.now += 2 * DAY
    r.push.put(ann, browsers[0])
    const last = service.subscribe()
    r.push.put(ann, last)
    assert.deepEqual(
      new Set(rows(r).map((row) => row.endpoint)),
      new Set(
        [other, last, browsers[0]!, ...browsers.slice(2)].map(
          (browser) => browser.endpoint,
        ),
      ),
    )
    assert.equal(
      audits(r).at(-1),
      `push.off ${ann.accountId} ${short(browsers[1]!)} by account:${ann.accountId}`,
    )
  })

  it('U12 refuses keys that are not a browser’s, and repeats none of them', () => {
    const { endpoint, keys } = service.subscribe()
    const options = { services: [service.origin] }
    const off = Buffer.from(keys.p256dh, 'base64url')
    off[64]! ^= 1
    const hybrid = Buffer.from(keys.p256dh, 'base64url')
    hybrid[0] = 6 + (hybrid[64]! & 1)
    const compressed = String(
      ECDH.convertKey(
        keys.p256dh,
        'prime256v1',
        'base64url',
        'base64url',
        'compressed',
      ),
    )
    const cases: Array<[unknown, RegExp]> = [
      [{ ...keys, p256dh: off.toString('base64url') }, /not a point on P-256/],
      [
        { ...keys, p256dh: hybrid.toString('base64url') },
        /not a point on P-256/,
      ],
      [{ ...keys, p256dh: compressed }, /p256dh is 65 bytes/],
      [{ ...keys, p256dh: keys.p256dh + '=' }, /p256dh is 65 bytes/],
      [{ ...keys, p256dh: 5 }, /p256dh is 65 bytes/],
      [{ auth: keys.auth }, /p256dh is 65 bytes/],
      [{ ...keys, auth: keys.auth.slice(1) }, /auth is 16 bytes/],
      [{ ...keys, auth: '+'.repeat(22) }, /auth is 16 bytes/],
      [{ p256dh: keys.p256dh }, /auth is 16 bytes/],
      [undefined, /p256dh is 65 bytes/],
      ['keys', /p256dh is 65 bytes/],
    ]
    for (const [bad, why] of cases)
      assert.throws(
        () => asSubscription({ endpoint, keys: bad }, options),
        (error: Error) => {
          assert.match(error.message, why)
          for (const text of [endpoint, keys.p256dh, keys.auth])
            assert(!error.message.includes(text))
          return true
        },
      )
    for (const value of [undefined, null, 'x', []])
      assert.throws(() => asSubscription(value, options), /A push address/)
    assert.deepEqual(asSubscription({ endpoint, keys, more: 1 }, options), {
      endpoint,
      keys,
    })
  })

  describe('what ends one', () => {
    const parameters = (salt: string): ArgonParameters =>
      clientParameters(salt.repeat(16), DEFAULT_PASSWORD_COSTS)
    const password = async (): Promise<{
      clientHash: string
      clientParameters: ArgonParameters
    }> => ({
      clientHash: await clientPasswordHash('Ann-Horse-9', parameters('2a')),
      clientParameters: parameters('2a'),
    })

    /** Ann with two browsers, one with a message due, and Bob with one. */
    const three = async (): Promise<{
      r: Rig
      ann: Subscriber & { token: string }
      second: Subscriber & { token: string }
      /** The endpoints left, by the names of their browsers. */
      left: () => string[]
    }> => {
      const r = rig()
      await person(r, 'root', 'admin')
      const ann = await person(r, 'ann')
      const second = signedIn(r, ann.accountId)
      const bob = await person(r, 'bob')
      const browsers = {
        laptop: service.subscribe(),
        desk: service.subscribe(),
        bob: service.subscribe(),
      }
      r.push.put(ann, browsers.laptop)
      r.push.put(second, browsers.desk)
      r.push.put(bob, browsers.bob)
      delivery(r, browsers.laptop, '2026-12:50', 'sent')
      delivery(r, browsers.laptop, '2026-12:80', 'due')
      delivery(r, browsers.bob, '2026-12:95', 'due')
      return {
        r,
        ann,
        second,
        left: (): string[] => {
          const found = rows(r).map((row) => row.endpoint)
          return Object.entries(browsers)
            .filter(([, browser]) => found.includes(browser.endpoint))
            .map(([name]) => name)
        },
      }
    }
    const ALL = ['laptop', 'desk', 'bob']

    it('U12 signing out ends that browser’s, with what was due to it', async () => {
      const { r, ann, left } = await three()
      const ended: string[] = []
      r.auth.onEnd = (id): void => {
        ended.push(id)
      }
      r.auth.signOut(ann.token)
      assert.deepEqual(left(), ['desk', 'bob'])
      assert.deepEqual(ended, [ann.session])
      assert.deepEqual(deliveries(r), ['2026-12:50 sent', '2026-12:95 due'])
      assert.match(
        audits(r).at(-1)!,
        new RegExp(
          `^push.off ${ann.accountId} [0-9a-f]{8} by account:${ann.accountId}$`,
        ),
      )
      r.auth.signOut(undefined)
      r.auth.signOut(ann.token)
      assert.deepEqual(left(), ['desk', 'bob'])
    })

    it('U12 signing out ends it also when the session had run out', async () => {
      const { r, ann, left } = await three()
      r.clock.now += 15 * DAY
      r.auth.prune()
      r.auth.signOut(ann.token)
      assert.deepEqual(left(), ['desk', 'bob'])
    })

    it('U12 a session that runs out, or restarts for a group, keeps it', async () => {
      const { r, ann, second, left } = await three()
      const group = r.people.createGroup(localOperator, {
        name: 'QA',
      })
      r.people.updateGroup(localOperator, group.id, {
        members: [ann.accountId],
      })
      assert.equal(r.auth.session(ann.token), undefined)
      r.people.updateGroup(localOperator, group.id, { members: [] })
      r.people.removeGroup(localOperator, group.id)
      assert.deepEqual(left(), ALL)
      r.clock.now += 15 * DAY
      assert.equal(r.auth.session(second.token), undefined)
      r.auth.prune()
      r.push.prune()
      assert.deepEqual(left(), ALL)
    })

    it('U12 a role, a password, a disabled account and an address taken away end all of the account’s; other edits none', async () => {
      const ends: Array<[string, unknown]> = [
        ['a role', { role: 'admin' }],
        ['a password', { password: await password() }],
        ['disabled', { disabled: true }],
        ['an address', { emails: [] }],
      ]
      for (const [name, change] of ends) {
        const { r, ann, left } = await three()
        await r.people.update(localOperator, ann.accountId, change)
        assert.deepEqual(left(), ['bob'], name)
        assert.deepEqual(deliveries(r), ['2026-12:50 sent', '2026-12:95 due'])
        const off = audits(r).filter((line) => line.startsWith('push.off'))
        assert.equal(off.length, 2)
        for (const line of off)
          assert(line.startsWith(`push.off ${ann.accountId} `), line)
        assert(off.every((line) => line.endsWith('by local operator')))
      }
      const { r, ann, left } = await three()
      await r.people.update(localOperator, ann.accountId, {
        name: 'Ann B.',
        username: 'annb',
        emails: ['ann@example.test', 'ann2@example.test'],
      })
      // Their own address, which ends no session either.
      await r.people.update(ann.actor, ann.accountId, {
        emails: ['ann2@example.test'],
      })
      assert.deepEqual(left(), ALL)
      // A change that fails takes nothing with it.
      await assert.rejects(
        r.people.update(localOperator, ann.accountId, {
          role: 'tester',
          username: 'bob',
        }),
        /taken/,
      )
      assert.deepEqual(left(), ALL)
    })

    it('U12 removing the person ends all of theirs', async () => {
      const { r, ann, left } = await three()
      r.people.remove(localOperator, ann.accountId)
      assert.deepEqual(left(), ['bob'])
    })

    it('U12 a password set through an invitation link ends all of the person’s', async () => {
      const { r, ann, left } = await three()
      const { token } = r.people.invite(localOperator, ann.accountId)
      assert.deepEqual(left(), ALL)
      await r.people.acceptInvitation({ token, ...(await password()) })
      assert.deepEqual(left(), ['bob'])
    })

    it('U12 90 days without a visit end it, and what was sent is kept for 62', async () => {
      const { r, ann, left } = await three()
      const start = r.clock.now
      r.clock.now = start + DELIVERY_MS - 1
      r.push.prune()
      assert.equal(deliveries(r).length, 3)
      r.clock.now++
      r.push.prune()
      assert.deepEqual(deliveries(r), [])
      assert.deepEqual(left(), ALL)
      // One browser visits in time.
      const [row] = rows(r).filter((entry) => entry.session === ann.session)
      r.push.put(signedIn(r, ann.accountId), {
        endpoint: row!.endpoint,
        keys: service.subscribe().keys,
      })
      r.clock.now = start + SUBSCRIPTION_MS - 1
      r.push.prune()
      assert.deepEqual(left(), ALL)
      r.clock.now++
      r.push.prune()
      assert.deepEqual(left(), ['laptop'])
      assert(audits(r).at(-1)!.endsWith('by master'))
    })
  })
})
