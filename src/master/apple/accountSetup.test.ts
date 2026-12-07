import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { pinnedFetch } from '../../node/pinnedFetch.js'
import { cluster, type Cluster } from '../../test/cluster.js'
import { FakeApple } from '../../test/fakeApple.js'
import {
  FakeAppleConnect,
  fakeConnectKey,
  fakeSigningCertificate,
} from '../../test/fakeAppleConnect.js'
import { MASTER_SESSION_COOKIE } from '../auth.js'
import { appleSigning, keyOrigins } from '../reads.js'
import { localOperator } from '../roles.js'
import type {
  CertificateKind,
  CertificateView,
} from '../../apple/certificates.js'
import { FakeAppleWebSession } from '../../test/fakeAppleWebSession.js'
import {
  AppleSetup,
  type AppleSetupOptions,
  AppleTeamError,
  AppleWebError,
  AppStoreConnectWeb,
  matchTeams,
  type OlympusProvider,
  teamNameKey,
} from './accountSetup.js'

/** Apple setup over the fake website, with the master's key store and certificates in memory. */
function harness(
  options: { createFails?: Error; disconnected?: string[] } = {},
): {
  apple: FakeAppleWebSession
  setup: AppleSetup
  keys: Map<
    string,
    {
      issuerId: string
      keyId: string
      privateKey: string
      name: string
      createdByMason?: true
    }
  >
  certificates: CertificateView[]
} {
  const apple = new FakeAppleWebSession()
  const keys = new Map<
    string,
    {
      issuerId: string
      keyId: string
      privateKey: string
      name: string
      createdByMason?: true
    }
  >()
  const certificates: CertificateView[] = []
  const setupOptions: AppleSetupOptions = {
    web: () =>
      new AppStoreConnectWeb(apple.request, 'https://asc.example.test'),
    teamKey: (team) => keys.get(team),
    saveTeamKey: async (team, key) => {
      keys.set(team, key)
    },
    certificate: (team, kind) =>
      certificates.find((entry) => entry.team === team && entry.kind === kind),
    createCertificate: async (team: string, kind: CertificateKind) => {
      if (options.createFails != null) throw options.createFails
      const made = {
        id: certificates.length + 1,
        team,
        kind,
        serial: '01',
        name: 'Apple Distribution: Example',
        sha1: 'AA',
        expiresAt: 0,
        source: 'created',
        revoked: false,
      } as CertificateView
      certificates.push(made)
      return made
    },
    appleCertificates: async () => [
      'Apple Distribution: One (expires 2027-01-01)',
      'Apple Distribution: Two (expires 2027-02-01)',
    ],
    fingerprint: 'mldsa65:AbCdEfGh123',
    disconnected: () => options.disconnected ?? [],
  }
  const setup = new AppleSetup(setupOptions)
  return { apple, setup, keys, certificates }
}

// Replies are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

describe('Apple setup from an Apple ID', () => {
  it('U8.1 with one team, makes the key named for this master, stores it, and makes the distribution certificate', async () => {
    const { apple, setup, keys, certificates } = harness()
    assert.equal(setup.keyName, 'Mason AbCdEfGh')
    assert.deepEqual(await setup.teams(), [
      { id: 'ABCDE12345', name: 'Example Team', connect: true, paired: true },
    ])
    const result = await setup.setup()
    assert.equal(result.key, 'created')
    assert.equal(result.certificate, 'created')
    assert.deepEqual(result.team, { id: 'ABCDE12345', name: 'Example Team' })
    const stored = keys.get('ABCDE12345')!
    assert.equal(stored.issuerId, apple.teams[0]!.publicProviderId)
    assert.equal(stored.keyId, result.keyId)
    assert.match(stored.privateKey, /BEGIN PRIVATE KEY/)
    // Marked as Mason's own key, so Settings → Apple does not call it shared.
    assert.equal(stored.createdByMason, true)
    assert.equal(apple.keys[0]!.nickname, 'Mason AbCdEfGh')
    assert.equal(certificates.length, 1)
    // The only team is already the session's: no switch.
    assert(!apple.calls.includes('POST /olympus/v1/session'))
  })

  it('U8.2 with several teams, nothing is made until one is picked', async () => {
    const { apple, setup, keys } = harness()
    apple.teams.push({
      providerId: 2,
      publicProviderId: 'b2c3d4e5-0000-0000-0000-000000000000',
      name: 'Other Team',
      teamId: 'ZYXWV98765',
    })
    await assert.rejects(setup.setup(), /Choose the team to set up/)
    await assert.rejects(setup.setup('NOTATEAM00'), /not in team NOTATEAM00/)
    assert.equal(apple.keys.length, 0)
    const result = await setup.setup('ZYXWV98765')
    assert.equal(result.team.name, 'Other Team')
    assert(apple.calls.includes('POST /olympus/v1/session'))
    assert.equal(
      keys.get('ZYXWV98765')!.issuerId,
      'b2c3d4e5-0000-0000-0000-000000000000',
    )
    assert.equal(apple.keys[0]!.team, 2)
    assert(keys.has('ZYXWV98765'))
    apple.teams.length = 0
    await assert.rejects(setup.setup(), /belongs to no developer team/)
  })

  it('U8.2 a team disconnected from this master is not set up, named or as the only one; nothing is made at Apple', async () => {
    const { apple, setup, keys, certificates } = harness({
      disconnected: ['ABCDE12345'],
    })
    for (const team of [undefined, 'ABCDE12345'])
      await assert.rejects(
        setup.setup(team),
        (error: Error) =>
          error instanceof AppleWebError &&
          !(error instanceof AppleTeamError) &&
          /Example Team is disconnected from this master: connect it/.test(
            error.message,
          ),
      )
    assert.equal(apple.keys.length, 0)
    assert.equal(keys.size, 0)
    assert.equal(certificates.length, 0)
  })

  it('U8.3 setting up again makes nothing; a key named for this master without its stored key is replaced', async () => {
    const { apple, setup, keys, certificates } = harness()
    const first = await setup.setup()
    const again = await setup.setup()
    assert.equal(again.key, 'kept')
    assert.equal(again.certificate, 'kept')
    assert.equal(apple.keys.length, 1)
    assert.equal(certificates.length, 1)
    // A database restored from before the key was made.
    keys.delete('ABCDE12345')
    const replaced = await setup.setup()
    assert.equal(replaced.key, 'replaced')
    assert.notEqual(replaced.keyId, first.keyId)
    assert.equal(
      apple.keys.find((key) => key.id === first.keyId)!.active,
      false,
    )
    assert.equal(keys.get('ABCDE12345')!.keyId, replaced.keyId)
  })

  it('U17 a key that cannot be made leaves the stored key active: this master’s earlier keys are revoked only once the new one is stored', async () => {
    const { apple, setup, keys } = harness()
    const first = await setup.setup()
    // The stored key is this master's own, so ownKey would revoke it.
    apple.refuseCreate = 500
    await assert.rejects(setup.ownKey('ABCDE12345'), /500/)
    assert.equal(
      apple.keys.find((key) => key.id === first.keyId)!.active,
      true,
    )
    assert.equal(keys.get('ABCDE12345')!.keyId, first.keyId)
    assert(!apple.calls.some((call) => call.startsWith('PATCH ')))
    // Made and stored: the earlier key goes after.
    apple.refuseCreate = undefined
    const own = await setup.ownKey('ABCDE12345')
    assert.notEqual(own.keyId, first.keyId)
    assert.equal(keys.get('ABCDE12345')!.keyId, own.keyId)
    assert.equal(
      apple.keys.find((key) => key.id === first.keyId)!.active,
      false,
    )
    assert.equal(apple.keys.find((key) => key.id === own.keyId)!.active, true)
    const order = apple.calls.filter((call) =>
      /^(POST|PATCH) \/iris\/v1\/apiKeys/.test(call),
    )
    assert.deepEqual(order.slice(-2), [
      'POST /iris/v1/apiKeys',
      `PATCH /iris/v1/apiKeys/${first.keyId}`,
    ])
  })

  it('U8.4 an Apple ID without the role, and a team without API access, stop setup saying what to do', async () => {
    const { apple, setup } = harness()
    apple.refuse = 403
    await assert.rejects(
      setup.setup(),
      /must be the team’s Account Holder or an Admin, and the team must have App Store Connect API access/,
    )
    apple.refuse = 401
    await assert.rejects(setup.setup(), /sign in with the Apple ID again/)
    apple.refuse = 500
    await assert.rejects(
      setup.setup(),
      /App Store Connect GET \/olympus\/v1\/session: 500/,
    )
    const signedOutOptions: AppleSetupOptions = {
      web: () => undefined,
      teamKey: () => undefined,
      saveTeamKey: async () => undefined,
      certificate: () => undefined,
      createCertificate: async () => {
        throw new Error('unused')
      },
      appleCertificates: async () => [],
      fingerprint: 'mldsa65:x',
    }
    const signedOut = new AppleSetup(signedOutOptions)
    await assert.rejects(signedOut.teams(), /Sign in with the Apple ID first/)
  })

  it('U8.5 Apple’s certificate limit is reported with the existing certificates; nothing is revoked', async () => {
    const { apple, setup } = harness({
      createFails: new Error(
        'You already have a current Distribution certificate or a pending certificate request',
      ),
    })
    await assert.rejects(
      setup.setup(),
      (error: unknown) =>
        error instanceof AppleWebError &&
        /Apple allows no more distribution certificates for Example Team: Apple Distribution: One \(expires 2027-01-01\), Apple Distribution: Two/.test(
          error.message,
        ),
    )
    assert(!apple.calls.some((call) => call.startsWith('PATCH')))
    const { setup: other } = harness({
      createFails: new Error('network down'),
    })
    await assert.rejects(other.setup(), /network down/)
  })

  it('U8.6 a key entered by hand that still works is left alone', async () => {
    const { apple, setup, keys } = harness()
    // A person made this key in App Store Connect and entered it on the Apple page.
    apple.current = 1
    apple.keys.push({
      id: 'MANUAL1234',
      nickname: 'CI',
      active: true,
      team: 1,
      downloaded: true,
    })
    keys.set('ABCDE12345', {
      issuerId: apple.teams[0]!.publicProviderId,
      keyId: 'MANUAL1234',
      privateKey: 'pem',
      name: 'Example Team',
    })
    const result = await setup.setup()
    assert.equal(result.key, 'kept')
    assert.equal(result.keyId, 'MANUAL1234')
    assert.equal(apple.keys.length, 1)
    // The website's private key is offered once.
    const web = new AppStoreConnectWeb(
      apple.request,
      'https://asc.example.test',
    )
    await assert.rejects(
      web.downloadKey('MANUAL1234'),
      /no longer offers this key’s private key/,
    )
    await assert.rejects(web.downloadKey('NOSUCHKEY0'), /404/)
  })
  it('U8.15 a team the two sites name differently is paired by its name without case, punctuation and company suffixes, else as the only one left', async () => {
    assert.equal(teamNameKey('Example, Inc.'), 'example')
    assert.equal(teamNameKey('Sample  L.L.C.'), 'sample')
    assert.equal(teamNameKey('Société Générale S.A.'), 'societe generale')
    assert.equal(teamNameKey('Example Co., Ltd'), 'example')
    assert.equal(teamNameKey('Co'), 'co')
    const { apple, setup, keys } = harness()
    apple.teams[0]!.developerName = 'EXAMPLE TEAM, Inc.'
    apple.teams.push({
      providerId: 2,
      publicProviderId: 'b2c3d4e5-0000-0000-0000-000000000000',
      name: 'Second ATM LLC',
      teamId: 'ZYXWV98765',
      developerName: 'Second Wallet',
    })
    assert.deepEqual(await setup.teams(), [
      { id: 'ABCDE12345', name: 'Example Team', connect: true, paired: true },
      { id: 'ZYXWV98765', name: 'Second ATM LLC', connect: true, paired: true },
    ])
    const result = await setup.setup('ZYXWV98765')
    assert.deepEqual(result.team, { id: 'ZYXWV98765', name: 'Second ATM LLC' })
    assert.equal(
      keys.get('ZYXWV98765')!.issuerId,
      'b2c3d4e5-0000-0000-0000-000000000000',
    )
    assert.equal(apple.keys[0]!.team, 2)
    await setup.setup('ABCDE12345')
    assert.equal(
      keys.get('ABCDE12345')!.issuerId,
      apple.teams[0]!.publicProviderId,
    )
  })

  it('U8.16 a team App Store Connect does not list, or cannot be told apart, is offered and its setup says why; nothing is made', async () => {
    const { apple, setup } = harness()
    apple.teams.push({
      providerId: 2,
      publicProviderId: 'b2c3d4e5-0000-0000-0000-000000000000',
      name: 'Other Team',
      teamId: 'ZYXWV98765',
      inConnect: false,
    })
    assert.deepEqual(await setup.teams(), [
      { id: 'ABCDE12345', name: 'Example Team', connect: true, paired: true },
      { id: 'ZYXWV98765', name: 'Other Team', connect: false, paired: false },
    ])
    await assert.rejects(
      setup.setup('ZYXWV98765'),
      (error: unknown) =>
        error instanceof AppleTeamError &&
        error.team.id === 'ZYXWV98765' &&
        /^App Store Connect lists no team for Other Team to this Apple ID: add the Apple ID to the team in App Store Connect’s Users and Access/.test(
          error.message,
        ),
    )
    // Two of each left over under unlike names: none is guessed.
    apple.teams[1]!.inConnect = true
    apple.teams[1]!.developerName = 'Third Name'
    apple.teams.push({
      providerId: 3,
      publicProviderId: 'c3d4e5f6-0000-0000-0000-000000000000',
      name: 'Fourth Name',
      teamId: 'QWERT12345',
      developerName: 'Fifth Name',
    })
    // App Store Connect lists them, so they are offered as listed, unpaired.
    assert.deepEqual(
      (await setup.teams()).map((team) => [team.id, team.connect, team.paired]),
      [
        ['ABCDE12345', true, true],
        ['ZYXWV98765', true, false],
        ['QWERT12345', true, false],
      ],
    )
    await assert.rejects(
      setup.setup('QWERT12345'),
      /names this Apple ID’s other teams Other Team, Fourth Name, and none is plainly Fifth Name; store the team’s App Store Connect key with mason settings set apple$/,
    )
    assert.equal(apple.keys.length, 0)
    assert(!apple.calls.includes('POST /olympus/v1/session'))
  })
  it('U8.18 a switch to another team App Store Connect refuses fails that team’s setup with Apple’s reason; nothing is made', async () => {
    const { apple, setup, keys } = harness()
    apple.teams.push({
      providerId: 2,
      publicProviderId: 'b2c3d4e5-0000-0000-0000-000000000000',
      name: 'Other Team',
      teamId: 'ZYXWV98765',
    })
    apple.refuseSwitch = 403
    apple.switchReason = 'Switching is refused'
    await assert.rejects(
      setup.setup('ZYXWV98765'),
      (error: unknown) =>
        error instanceof AppleTeamError &&
        error.team.id === 'ZYXWV98765' &&
        error.message ===
          'App Store Connect refused to switch the session to this team (403: Forbidden: Switching is refused)',
    )
    assert.equal(apple.keys.length, 0)
    assert.equal(keys.size, 0)
    // A 403 with no reason of Apple's is the role or the API access.
    apple.switchReason = undefined
    await assert.rejects(
      setup.setup('ZYXWV98765'),
      /Apple refused: the Apple ID must be the team’s Account Holder or an Admin/,
    )
    // A 401 the session still answers refuses the switch only.
    apple.refuseSwitch = 401
    await assert.rejects(
      setup.setup('ZYXWV98765'),
      /App Store Connect refused to switch the session to this team \(401\)$/,
    )
    // A 401 because the session ended says so.
    apple.endOnSwitch = true
    await assert.rejects(
      setup.setup('ZYXWV98765'),
      /The Apple session ended: sign in with the Apple ID again$/,
    )
    apple.refuse = undefined
    apple.refuseSwitch = undefined
    // The first team, already the session's, needs no switch.
    assert.equal((await setup.setup('ABCDE12345')).key, 'created')
  })

  it('U8.21 names in any script pair by their key; names with no key pair with nothing', async () => {
    assert.equal(teamNameKey('エッジ株式会社'), 'エッジ株式会社')
    assert.equal(teamNameKey('ООО «Ромашка»'), 'ооо ромашка')
    assert.equal(teamNameKey('—'), '')
    assert.notEqual(teamNameKey('ジ'), teamNameKey('シ'))
    const provider = (providerId: number, name: string): OlympusProvider => ({
      providerId,
      name,
    })
    // The same name in another script's punctuation pairs; two names of only punctuation do not.
    assert.deepEqual(
      matchTeams(
        [provider(1, 'エッジ株式会社'), provider(2, '—'), provider(3, 'X')],
        [
          { teamId: 'AAAAA11111', name: 'エッジ株式会社.' },
          { teamId: 'BBBBB22222', name: '···' },
          { teamId: 'CCCCC33333', name: 'Y' },
        ],
      ).map((team) => [team.id, team.providerId]),
      [
        ['AAAAA11111', 1],
        ['BBBBB22222', undefined],
        ['CCCCC33333', undefined],
      ],
    )
  })

  it('U8.22 with no team named, setup takes the one team App Store Connect lists; the teams are read again only when older than asked', async () => {
    const { apple, setup, keys } = harness()
    apple.teams.push({
      providerId: 2,
      publicProviderId: 'b2c3d4e5-0000-0000-0000-000000000000',
      name: 'Portal Only',
      teamId: 'ZYXWV98765',
      inConnect: false,
    })
    assert.deepEqual(await setup.teams(), [
      { id: 'ABCDE12345', name: 'Example Team', connect: true, paired: true },
      { id: 'ZYXWV98765', name: 'Portal Only', connect: false, paired: false },
    ])
    const result = await setup.setup()
    assert.equal(result.team.id, 'ABCDE12345')
    assert(keys.has('ABCDE12345'))
    // A page read again and again reads Apple once.
    const reads = (): number =>
      apple.calls.filter(
        (call) =>
          call === 'POST /services-account/QH65B2/account/listTeams.action',
      ).length
    const before = reads()
    await setup.teams()
    await Promise.all([setup.recentTeams(60_000), setup.recentTeams(60_000)])
    assert.equal(reads(), before + 1)
    await setup.recentTeams(0)
    assert.equal(reads(), before + 2)
  })
})

describe('Apple setup when the master stops', function () {
  this.timeout(60_000)
  it('U8.14 stop() waits for a team setup that has started, and starts no app setup after it', async () => {
    const appleId = 'stop@example.com'
    const password = 'Apple-Password-9'
    const connectKey = fakeConnectKey()
    const apple = new FakeApple(appleId, password)
    const web = new FakeAppleWebSession()
    const connect = new FakeAppleConnect(connectKey, 'ABCDE12345')
    await apple.start()
    await connect.start()
    apple.web = web
    apple.twoFactor = false
    web.teams[0]!.publicProviderId = connectKey.issuerId
    web.nextKeys.push({
      keyId: connectKey.keyId,
      privateKey: connectKey.privateKey,
    })
    const c = await cluster(
      mkdtempSync(
        path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'apple-stop-'),
      ),
      {
        workers: [],
        master: { testEndpoints: true },
        masterOptions: { appleEndpoints: apple.endpoints },
      },
    )
    try {
      const master = c.master.master!
      const admin = { role: 'admin' as const, label: 'paul' }
      await master.settings.set(admin, 'apple', {
        endpoints: connect.endpoints,
      })
      let release = (): void => undefined
      web.hold = {
        path: /^\/iris\/v1\/apiKeys$/,
        until: new Promise((resolve) => {
          release = resolve
        }),
      }
      assert.equal(
        (await master.appleSignIn(admin, appleId, password)).state,
        'signedIn',
      )
      await c.until(
        () =>
          web.calls.includes('GET /iris/v1/apiKeys') &&
          master.appleTeamsInSetup().includes('ABCDE12345'),
        20_000,
        'the team setup',
      )
      const state: { stopped: boolean; certificate?: unknown } = {
        stopped: false,
      }
      const stopping = master.stop().then(() => {
        state.stopped = true
        state.certificate = master.appleSigning.certificates.current(
          'ABCDE12345',
          'distribution',
        )
      })
      await new Promise((resolve) => setTimeout(resolve, 300))
      assert.equal(state.stopped, false)
      web.hold = undefined
      release()
      await stopping
      // The setup finished before stop() did; no app setup followed it.
      assert(state.certificate != null)
      assert.equal(web.keys.length, 1)
    } finally {
      await c.close()
      await connect.close()
      await apple.close()
    }
  })
})

describe('Apple setup on a master', function () {
  this.timeout(60_000)
  const appleId = 'builds@example.com'
  const password = 'Apple-Password-9'
  const admin = { role: 'admin' as const, label: 'paul' }
  const connectKey = fakeConnectKey()
  const apple = new FakeApple(appleId, password)
  const web = new FakeAppleWebSession()
  const connect = new FakeAppleConnect(connectKey, 'ABCDE12345')
  let c: Cluster
  // The master's own lines, while a test listens for them.
  let printed: string[] | undefined
  before(async () => {
    await apple.start()
    await connect.start()
    apple.web = web
    web.teams[0]!.publicProviderId = connectKey.issuerId
    web.nextKeys.push({
      keyId: connectKey.keyId,
      privateKey: connectKey.privateKey,
    })
    c = await cluster(
      mkdtempSync(
        path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'apple-setup-'),
      ),
      {
        workers: [],
        master: { testEndpoints: true },
        masterOptions: { appleEndpoints: apple.endpoints },
        print: (line) => printed?.push(line),
      },
    )
    await c.master.master!.settings.set(admin, 'apple', {
      endpoints: connect.endpoints,
    })
  })
  after(async () => {
    await c?.close()
    await connect.close()
    await apple.close()
  })

  /** Settings → Apple as a manager reads it: the page is the web app's. */
  let settingsToken: string | undefined
  const settingsPage = async (): Promise<Json> => {
    const master = c.master.master!
    if (settingsToken == null) {
      const person = (
        await master.people.create(localOperator, {
          emails: ['manager.person@example.test', 'manager@example.test'],
          name: 'manager person',
          role: 'manager',
        })
      ).id
      settingsToken = master.auth.start(person, '127.0.0.1').token
    }
    const get = async (route: string): ReturnType<typeof pinnedFetch> =>
      await pinnedFetch(
        `${c.master.web!.url.replace(/\/\/[^:]+:/, '//127.0.0.1:')}${route}`,
        { headers: { cookie: `${MASTER_SESSION_COOKIE}=${settingsToken}` } },
        c.master.web!.certificate!.pin,
      )
    const page = await get('/settings')
    assert.equal(page.status, 200)
    assert.match(await page.text(), /<div id="root"><\/div>/)
    const signing = await get('/api/v2/apple/signing')
    assert.equal(signing.status, 200)
    return await signing.json()
  }
  const setups = (): Array<{ target: string; via: string }> =>
    c.master
      .master!.database.db.prepare(
        "SELECT target,via FROM audit WHERE action='apple.setup' ORDER BY id",
      )
      .all() as Array<{ target: string; via: string }>
  /** A sign-in Apple asks no code for, as from a trusted device. */
  const signInTrusted = async (): Promise<void> => {
    apple.twoFactor = false
    try {
      const status = await c.master.master!.appleSignIn(
        admin,
        appleId,
        password,
      )
      assert.equal(status.state, 'signedIn')
    } finally {
      apple.twoFactor = true
    }
  }
  /** Waits for the sign-in's background setup to read the teams, and a little more. */
  const settled = async (from: number): Promise<void> => {
    await c.until(
      () =>
        web.calls
          .slice(from)
          .includes('POST /services-account/QH65B2/account/listTeams.action'),
      20_000,
      'the teams read',
    )
    await c.until(
      () => c.master.master!.appleTeamsInSetup().length === 0,
      20_000,
      'the team setups',
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  const distribution = (team: string): CertificateView | undefined =>
    c.master.master!.appleSigning.certificates.current(team, 'distribution')
  const signingNotices = (): string[] =>
    c.master
      .master!.notices()
      .filter((notice) => /^(Signing for|Mason could not read)/.test(notice))

  it('U8.7 signing in with a code sets the team up in the background; a failure is a notice until a setup succeeds; Settings shows it', async () => {
    const master = c.master.master!
    const before = await c.api('GET', '/api/v2/apple/setup')
    assert.equal(before.status, 400)
    assert.match(before.text, /Sign in with the Apple ID first/)
    // Apple's certificate limit stops the first setup.
    connect.refuseCertificates =
      'You already have a current Distribution certificate or a pending certificate request.'
    connect.addCertificate(
      fakeSigningCertificate(
        'Apple Distribution: Old (ABCDE12345)',
        'ABCDE12345',
      ).certificate,
    )
    assert.equal(
      (await master.appleSignIn(admin, appleId, password)).state,
      'needsCode',
    )
    assert.equal(web.calls.length, 0)
    // The code's answer does not wait for the setup, which Apple holds.
    let release = (): void => undefined
    web.hold = {
      path: /listTeams/,
      until: new Promise((resolve) => {
        release = resolve
      }),
    }
    const signedIn = await c.api('POST', '/api/v2/apple/session/code', {
      code: apple.code,
    })
    assert.equal(signedIn.status, 200, signedIn.text)
    assert.equal(signedIn.json.state, 'signedIn')
    await c.until(
      () =>
        web.calls.includes(
          'POST /services-account/QH65B2/account/listTeams.action',
        ),
      20_000,
      'the setup starting',
    )
    assert.equal(web.keys.length, 0)
    web.hold = undefined
    release()

    const notice = await c.until(
      () => signingNotices()[0],
      20_000,
      'the setup notice',
    )
    assert.match(
      notice,
      /^Signing for Example Team \(ABCDE12345\) is not set up: Apple allows no more distribution certificates for Example Team: [^"]*Apple Distribution: Old \(ABCDE12345\)[^"]* \(expires \d{4}-\d{2}-\d{2}\)\. Revoke one .*then check signing again\.$/,
    )
    // The key was made and stored before Apple refused the certificate.
    assert.equal(web.keys.length, 1)
    assert.equal(distribution('ABCDE12345'), undefined)
    assert.deepEqual(setups(), [])
    const failed = await settingsPage()
    // The team's failure is shown with its own button to set it up again.
    assert.match(
      failed.failures.ABCDE12345,
      /^Signing for Example Team \(ABCDE12345\) is not set up: Apple allows no more/,
    )
    assert(
      failed.setup.teams.some(
        (team: Json) =>
          team.id === 'ABCDE12345' && team.name === 'Example Team',
      ),
    )
    // Its key may be stored, but it holds no distribution certificate.
    assert.equal(
      (failed.setup.configured as Json[]).find(
        (team) => team.id === 'ABCDE12345',
      )?.certificate,
      undefined,
    )
    connect.refuseCertificates = undefined

    // Checking again goes through the same setup, and clears the notice.
    const made = await c.api('POST', '/api/v2/apple/setup', { team: '' })
    assert.equal(made.status, 200, made.text)
    assert.deepEqual(made.json, {
      team: { id: 'ABCDE12345', name: 'Example Team' },
      key: 'kept',
      keyId: connectKey.keyId,
      certificate: 'created',
    })
    assert.deepEqual(signingNotices(), [])
    const stored = master.settings.value('apple') as {
      appleId: string
      teams: Record<string, { keyId: string; issuerId: string; name: string }>
    }
    assert.equal(stored.appleId, appleId)
    assert.equal(stored.teams.ABCDE12345!.issuerId, connectKey.issuerId)
    assert.equal(stored.teams.ABCDE12345!.name, 'Example Team')
    const shown = await c.api('GET', '/api/v2/settings/apple')
    assert(!shown.text.includes('PRIVATE KEY'))
    assert(distribution('ABCDE12345') != null)
    const again = await c.api('POST', '/api/v2/apple/setup', {
      team: 'ABCDE12345',
    })
    assert.equal(again.json.key, 'kept')
    assert.equal(again.json.certificate, 'kept')
    assert.equal(web.keys.length, 1)
    assert.equal(setups().length, 2)
    assert(setups().every((row) => row.target === 'ABCDE12345'))

    const developer = master.keys.create(admin, { role: 'developer' }).token
    for (const [method, body] of [
      ['GET', undefined],
      ['POST', {}],
    ] as const)
      assert.equal(
        (await c.api(method, '/api/v2/apple/setup', body, developer)).status,
        403,
      )
    // A team is disconnected from this master and connected again by a manager or administrator.
    const connection = '/api/v2/apple/teams/ABCDE12345/connection'
    assert.equal(
      (await c.api('POST', connection, { connected: false }, developer)).status,
      403,
    )
    assert.equal(
      (
        await c.api('POST', '/api/v2/apple/teams/bad/connection', {
          connected: false,
        })
      ).status,
      400,
    )
    assert.equal((await c.api('POST', connection, {})).status, 400)
    assert.deepEqual(
      (await c.api('POST', connection, { connected: false })).json,
      { team: 'ABCDE12345', connected: false },
    )
    assert.deepEqual((await settingsPage()).disconnected, ['ABCDE12345'])
    assert.deepEqual(
      (await c.api('POST', connection, { connected: true })).json,
      { team: 'ABCDE12345', connected: true },
    )
    assert.deepEqual((await settingsPage()).disconnected, [])

    // The Settings page says what is set up, and offers checking again.
    const signing = await settingsPage()
    assert.deepEqual(signing.setup.teams, [
      { id: 'ABCDE12345', name: 'Example Team', connect: true, paired: true },
    ])
    assert.match(signing.setup.keyName, /^Mason /)
    const team = signing.setup.configured.find(
      (entry: Json) => entry.id === 'ABCDE12345',
    )
    assert.equal(team.name, 'Example Team')
    assert.equal(team.keyId, 'FAKEKEY123')
    assert.equal(
      team.certificate.name,
      'Apple Distribution: Fake Team (ABCDE12345)',
    )
    assert.equal(typeof team.certificate.expiresAt, 'number')
    assert.deepEqual(signing.failures, {})
    // Signed in, the Apple ID form is filled in for signing in again.
    assert.equal(signing.signedIn, true)
    assert.equal(signing.appleId, 'builds@example.com')
    // A website that refuses is shown, not a broken page.
    web.refuse = 403
    assert.match((await settingsPage()).setup.error, /Apple refused/)
    web.refuse = undefined
  })

  it('U8.8 signing in again leaves a team with a stored key alone', async () => {
    const from = web.calls.length
    const audited = setups().length
    await signInTrusted()
    await settled(from)
    assert(!web.calls.slice(from).some((call) => call.includes('/iris/')))
    assert.equal(setups().length, audited)
    assert.equal(web.keys.length, 1)
  })

  it('U8.9 signing in without a code sets the only team up once, though it signs in twice at once, audited as the person who signed in', async () => {
    const master = c.master.master!
    // A master restored without the team's key or certificate.
    master.appleSigning.certificates.remove(distribution('ABCDE12345')!.id)
    await master.settings.set(admin, 'apple', { teams: null })
    const next = { ...connectKey, keyId: 'FAKEKEY456' }
    connect.teamKeys.push({ team: 'ABCDE12345', key: next })
    web.nextKeys.push({ keyId: next.keyId, privateKey: next.privateKey })
    await master.apple.signOut()
    const from = web.calls.length
    const made = web.keys.length
    apple.twoFactor = false
    const both = await Promise.all([
      master.appleSignIn(admin, appleId, password),
      master.appleSignIn(admin, appleId, password),
    ]).finally(() => {
      apple.twoFactor = true
    })
    assert.deepEqual(
      both.map((status) => status.state),
      ['signedIn', 'signedIn'],
    )
    await settled(from)
    // Each sign-in reads the teams; the one that finds the team not being set up sets it up.
    await c.until(
      () =>
        web.calls
          .slice(from)
          .filter(
            (call) =>
              call === 'POST /services-account/QH65B2/account/listTeams.action',
          ).length >= 3,
      20_000,
      'both sign-ins’ team reads, and the one setup’s',
    )
    await c.until(
      () => master.appleTeamsInSetup().length === 0,
      20_000,
      'the team setups',
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    // One key and one certificate, whichever setup made them.
    assert.equal(web.keys.length, made + 1)
    assert.equal(
      master.appleSigning.certificates
        .list()
        .filter(
          (entry) =>
            entry.team === 'ABCDE12345' && entry.kind === 'distribution',
        ).length,
      1,
    )
    assert(distribution('ABCDE12345') != null)
    const stored = master.settings.value('apple') as {
      teams: Record<string, { keyId: string }>
    }
    assert.equal(stored.teams.ABCDE12345!.keyId, 'FAKEKEY456')
    // The old key named for this master was revoked for the new one.
    assert.equal(
      web.keys.find((key) => key.id === connectKey.keyId)!.active,
      false,
    )
    assert.deepEqual(
      { ...setups().at(-1) },
      { target: 'ABCDE12345', via: 'paul' },
    )
    assert.deepEqual(signingNotices(), [])
  })

  it('U8.10 of several teams, only those this master uses are set up by themselves and another from its button; a failed one is set up again at the next sign-in; one the Apple ID left is forgotten', async () => {
    const master = c.master.master!
    const other = { ...fakeConnectKey(), keyId: 'OTHERKEY12' }
    web.teams.push({
      providerId: 2,
      publicProviderId: other.issuerId,
      name: 'Other Team',
      teamId: 'ZYXWV98765',
    })
    connect.teamKeys.push({ team: 'ZYXWV98765', key: other })
    const first = { ...connectKey, keyId: 'FAKEKEY789' }
    connect.teamKeys.push({ team: 'ABCDE12345', key: first })
    web.nextKeys.push(
      { keyId: other.keyId, privateKey: other.privateKey },
      { keyId: first.keyId, privateKey: first.privateKey },
    )
    master.appleSigning.certificates.remove(distribution('ABCDE12345')!.id)
    await master.settings.set(admin, 'apple', { teams: null })
    const audited = setups().length
    const stored = (): Record<string, { keyId: string; issuerId: string }> =>
      (
        master.settings.value('apple') as {
          teams?: Record<string, { keyId: string; issuerId: string }>
        }
      ).teams ?? {}
    // Neither team is one this master uses yet: nothing is made.
    let from = web.calls.length
    await signInTrusted()
    await settled(from)
    assert(!web.calls.slice(from).some((call) => call.includes('/iris/')))
    assert.deepEqual(stored(), {})
    let signing = await settingsPage()
    // Each team is offered, not set up, with its own Set up button.
    assert.deepEqual(
      (signing.setup.teams as Json[]).map((team) => team.id).sort(),
      ['ABCDE12345', 'ZYXWV98765'],
    )
    assert.deepEqual(signing.setup.configured, [])

    // An app ID assigned to a team makes it one this master uses, set up at once while signed in.
    master.projects.save(admin, 'edge', {
      name: 'Edge',
      repository: 'https://github.com/a/edge',
    })
    from = web.calls.length
    master.projects.addApp(admin, 'edge', {
      bundleId: 'app.example.other',
      name: 'Other',
      platforms: ['ios'],
      apple: { team: 'ZYXWV98765' },
    })
    await settled(from)
    // A sign-in after it leaves it alone.
    from = web.calls.length
    await signInTrusted()
    await settled(from)
    assert.equal(stored().ZYXWV98765!.keyId, 'OTHERKEY12')
    assert.equal(stored().ZYXWV98765!.issuerId, other.issuerId)
    assert.equal(stored().ABCDE12345, undefined)
    assert.equal(
      distribution('ZYXWV98765')!.name,
      'Apple Distribution: Fake Team (ZYXWV98765)',
    )
    // The other team's button sets it up.
    const made = await c.api('POST', '/api/v2/apple/setup', {
      team: 'ABCDE12345',
    })
    assert.equal(made.status, 200, made.text)
    assert.equal(made.json.key, 'replaced')
    assert.equal(stored().ABCDE12345!.keyId, 'FAKEKEY789')
    assert(distribution('ABCDE12345') != null)
    assert.deepEqual(
      setups()
        .slice(audited)
        .map((row) => row.target),
      ['ZYXWV98765', 'ABCDE12345'],
    )
    signing = await settingsPage()
    assert.deepEqual(
      (signing.setup.configured as Json[]).map((team) => team.name).sort(),
      ['Example Team', 'Other Team'],
    )
    assert.deepEqual(signing.failures, {})
    // With several teams, checking again names one.
    const unnamed = await c.api('POST', '/api/v2/apple/setup', {})
    assert.equal(unnamed.status, 400)
    assert.match(unnamed.text, /Choose the team to set up/)

    // A team whose last setup failed is tried again, though its key is stored.
    master.appleSigning.certificates.remove(distribution('ZYXWV98765')!.id)
    master.appleSigning.setupFailed(
      { id: 'ZYXWV98765', name: 'Other Team' },
      'Apple was down',
    )
    assert.deepEqual(signingNotices(), [
      'Signing for Other Team (ZYXWV98765) is not set up: Apple was down',
    ])
    from = web.calls.length
    await signInTrusted()
    await settled(from)
    assert(distribution('ZYXWV98765') != null)
    assert.deepEqual(signingNotices(), [])
    assert.equal(setups().at(-1)!.target, 'ZYXWV98765')
    assert.equal(stored().ZYXWV98765!.keyId, 'OTHERKEY12')

    // A team the Apple ID no longer belongs to leaves no notice behind.
    master.appleSigning.setupFailed(
      { id: 'GONE123456', name: 'Gone Team' },
      'Apple was down',
    )
    assert.equal(signingNotices().length, 1)
    from = web.calls.length
    await signInTrusted()
    await settled(from)
    assert.deepEqual(signingNotices(), [])
  })

  it('U8.11 a sign-in whose teams cannot be read says so until they can', async () => {
    const master = c.master.master!
    web.refuse = 403
    await signInTrusted()
    await c.until(() => signingNotices().length > 0, 20_000, 'the teams notice')
    assert.match(
      signingNotices()[0]!,
      /^Mason could not read the Apple ID’s teams to set signing up: Apple refused/,
    )
    web.refuse = undefined
    // Settings shows it, though Apple answers again, until a sign-in reads the teams.
    assert.match(
      (await settingsPage()).failures[''],
      /^Mason could not read the Apple ID’s teams/,
    )
    const from = web.calls.length
    await signInTrusted()
    await settled(from)
    assert.deepEqual(signingNotices(), [])
    assert.equal(master.apple.status().state, 'signedIn')
  })

  it('U8.12 a 401 from App Store Connect ends the session; a 403 does not', async () => {
    const master = c.master.master!
    // A 403 is the Apple ID's role or the team's API access.
    web.refuse = 403
    await assert.rejects(
      master.appleSetup.teams(),
      /must be the team’s Account Holder or an Admin/,
    )
    assert.equal(master.apple.status().state, 'signedIn')
    // Apple no longer takes the session: it is expired, and says sign in again.
    web.refuse = 401
    const refused = await c.api('GET', '/api/v2/apple/setup')
    assert.equal(refused.status, 400)
    assert.match(refused.text, /sign in with the Apple ID again/)
    const session = await c.api('GET', '/api/v2/apple/session')
    assert.equal(session.json.state, 'expired')
    assert.match(session.json.notice, /has lapsed: sign in again/)
    assert.match(session.json.error, /401 from \/olympus\/v1\/session/)
    assert(master.notices().some((notice) => /has lapsed/.test(notice)))
    const lapsed = await settingsPage()
    assert.equal(lapsed.signedIn, false)
    assert.equal(lapsed.setup, undefined)
    // A sign-in whose setup Apple answers 401 ends the same way, with no team notice.
    await signInTrusted()
    await c.until(
      () => master.apple.status().state === 'expired',
      20_000,
      'the session expired',
    )
    assert.deepEqual(signingNotices(), [])
    web.refuse = undefined

    // A session that ends during the first team's setup stops the rest.
    for (const team of [
      { id: 'ABCDE12345', name: 'Example Team' },
      { id: 'ZYXWV98765', name: 'Other Team' },
    ])
      master.appleSigning.setupFailed(team, 'Apple was down')
    web.refuse = 401
    web.refusePath = /^\/iris\//
    const from = web.calls.length
    // The master logs through its node's printer.
    const logs: string[] = []
    printed = logs
    try {
      await signInTrusted()
      await c.until(
        () => master.apple.status().state === 'expired',
        20_000,
        'the session expired during the setup',
      )
      await c.until(
        () => master.appleTeamsInSetup().length === 0,
        20_000,
        'the team setup',
      )
      await new Promise((resolve) => setTimeout(resolve, 300))
      assert.deepEqual(
        web.calls.slice(from).filter((call) => call.startsWith('GET /iris/')),
        ['GET /iris/v1/apiKeys'],
      )
      // Said once, not again for each team left.
      assert.deepEqual(
        logs.filter((line) => /^Apple setup/.test(line)),
        [
          'Apple setup of Example Team (ABCDE12345) failed: The Apple session ended: sign in with the Apple ID again',
          'Apple setup stopped: the Apple ID session ended',
        ],
      )
    } finally {
      // The next tests start from a web that answers, whatever this one did.
      printed = undefined
      web.refuse = undefined
      web.refusePath = undefined
    }
  })

  it('U14.14 a capability the API cannot enable goes through the developer site with the signed-in Apple ID’s session; signed out, it names the remedy', async () => {
    const master = c.master.master!
    apple.portal = { origin: connect.origin, cookie: connect.portalCookie! }
    await master.settings.set(admin, 'apple', {
      teams: { ABCDE12345: { ...connectKey, name: 'Example Team' } },
    })
    // The sign-in's own setup may make the team a key; it is one the fake trusts.
    web.nextKeys.push({
      keyId: connectKey.keyId,
      privateKey: connectKey.privateKey,
    })
    const from = web.calls.length
    await signInTrusted()
    await settled(from)
    const sync = async (): Promise<boolean> =>
      await master.appleSigning.profiles.syncCapabilities(
        'ABCDE12345',
        'app.example.ages',
        { 'com.apple.developer.declared-age-range': true },
        { platform: 'ios', distribution: 'adHoc' },
      )
    assert.equal(await sync(), true)
    const bundle = [...connect.bundleIds.values()].find(
      (item) => item.attributes.identifier === 'app.example.ages',
    )!
    assert.deepEqual(connect.capabilities.get(bundle.id), [
      'DECLARED_AGE_RANGE',
    ])
    // No CSRF tokens yet: the bundle ID was read on the site first, and the
    // tokens its answer carried were kept with the session and sent.
    const portal = (): string[] =>
      connect.calls
        .filter((call) => call.path.startsWith('/services-account/'))
        .map((call) => `${call.method} ${call.path}`)
    assert.deepEqual(portal(), [
      `POST /services-account/v1/bundleIds/${bundle.id}`,
      `PATCH /services-account/v1/bundleIds/${bundle.id}`,
    ])
    assert(master.apple.portalTokens())
    // Held now, they go with the next PATCH at once.
    assert.equal(
      await master.appleSigning.profiles.syncCapabilities(
        'ABCDE12345',
        'app.example.ages',
        { 'com.apple.developer.weatherkit': true },
        { platform: 'ios', distribution: 'adHoc' },
      ),
      true,
    )
    assert.deepEqual(portal().slice(2), [
      `PATCH /services-account/v1/bundleIds/${bundle.id}`,
    ])
    // Signed out, nothing reaches Apple and the failure says what to do.
    await master.apple.signOut()
    connect.capabilities.delete(bundle.id)
    await assert.rejects(
      sync(),
      /enable Declared Age Range for app\.example\.ages in the Apple Developer portal, or sign the Apple ID in on the master$/,
    )
    apple.portal = undefined
  })

  it('U8.17 an app ID given a team no key is stored for sets the team up at once; one given a team the Apple ID is not in is a notice', async () => {
    const master = c.master.master!
    const otherKey = connect.teamKeys.find(
      (entry) => entry.team === 'ZYXWV98765',
    )!.key
    await master.settings.set(admin, 'apple', {
      teams: {
        ABCDE12345: { ...connectKey, name: 'Example Team' },
        ZYXWV98765: { ...otherKey, name: 'Other Team' },
      },
    })
    for (const team of ['ABCDE12345', 'ZYXWV98765'])
      master.appleSigning.setupSucceeded(team)
    // A third team, named one way in App Store Connect and another on the developer site.
    const third = { ...fakeConnectKey(), keyId: 'THIRDKEY12' }
    web.teams.push({
      providerId: 3,
      publicProviderId: third.issuerId,
      name: 'Second ATM LLC',
      teamId: 'COINT12345',
      developerName: 'Second Wallet',
    })
    connect.teamKeys.push({ team: 'COINT12345', key: third })
    web.nextKeys.length = 0
    web.nextKeys.push({ keyId: third.keyId, privateKey: third.privateKey })
    let from = web.calls.length
    await signInTrusted()
    await settled(from)
    const stored = (): Record<string, { keyId: string; issuerId: string }> =>
      (
        master.settings.value('apple') as {
          teams?: Record<string, { keyId: string; issuerId: string }>
        }
      ).teams ?? {}
    // No app ID uses it yet: the sign-in leaves it alone.
    assert.equal(stored().COINT12345, undefined)
    from = web.calls.length
    const audited = setups().length
    master.projects.addApp(admin, 'edge', {
      bundleId: 'app.example.coin',
      name: 'Coin',
      platforms: ['ios'],
      apple: { team: 'COINT12345' },
    })
    await settled(from)
    await c.until(
      () => distribution('COINT12345') != null,
      20_000,
      'the certificate',
    )
    assert.equal(stored().COINT12345!.keyId, 'THIRDKEY12')
    assert.equal(stored().COINT12345!.issuerId, third.issuerId)
    assert.equal(
      distribution('COINT12345')!.name,
      'Apple Distribution: Fake Team (COINT12345)',
    )
    // Only the new team is set up: its one read of the teams, and one setup.
    assert.equal(
      web.calls
        .slice(from)
        .filter(
          (call) =>
            call === 'POST /services-account/QH65B2/account/listTeams.action',
        ).length,
      1,
    )
    assert.deepEqual(
      setups()
        .slice(audited)
        .map((row) => row.target),
      ['COINT12345'],
    )
    // Its app ID's setup runs again with the key.
    await c.until(
      () =>
        !master
          .notices()
          .some((notice) =>
            /COINT12345 has no App Store Connect key/.test(notice),
          ),
      20_000,
      'the app ID set up with the key',
    )

    // A team the Apple ID is not in, with no key, says so, and Apple is not asked.
    from = web.calls.length
    master.projects.addApp(admin, 'edge', {
      bundleId: 'app.example.stranger',
      name: 'Stranger',
      platforms: ['ios'],
      apple: { team: 'STRNG12345' },
    })
    await c.until(
      () => signingNotices().some((notice) => notice.includes('STRNG12345')),
      20_000,
      'the notice',
    )
    assert.deepEqual(signingNotices(), [
      `Signing for the team of app.example.stranger (STRNG12345) is not set up: the Apple ID ${appleId} is not in team STRNG12345; sign in with an Apple ID that is, or store the team’s App Store Connect key`,
    ])
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.deepEqual(web.calls.slice(from), [])
    // Settings shows it on the team.
    assert.match(
      (await settingsPage()).failures.STRNG12345,
      /is not in team STRNG12345/,
    )
    // A change to a project that changes no team rewrites nothing.
    const written = (): unknown =>
      master.database.db
        .prepare('SELECT fetched_at FROM apple_cache WHERE key=?')
        .get('missing:STRNG12345')
    const at = written()
    await new Promise((resolve) => setTimeout(resolve, 20))
    master.projects.save(admin, 'edge', {
      name: 'Edge',
      repository: 'https://github.com/a/edge',
    })
    assert.deepEqual(written(), at)
    // No app ID using the team, no notice; one again, the notice again.
    master.projects.removeApp(admin, 'edge', 'app.example.stranger')
    assert.deepEqual(signingNotices(), [])
    master.projects.addApp(admin, 'edge', {
      bundleId: 'app.example.stranger',
      name: 'Stranger',
      platforms: ['ios'],
      apple: { team: 'STRNG12345' },
    })
    assert.equal(signingNotices().length, 1)
    // The team's key stored by hand ends it.
    const current = (
      master.settings.value('apple') as {
        teams: Record<string, { issuerId: string; keyId: string }>
      }
    ).teams
    await master.settings.set(admin, 'apple', {
      teams: {
        ...Object.fromEntries(
          Object.entries(current).map(([team, key]) => [
            team,
            {
              issuerId: key.issuerId,
              keyId: key.keyId,
              privateKey: { keep: true },
            },
          ]),
        ),
        STRNG12345: { ...fakeConnectKey(), keyId: 'STRNGKEY12' },
      },
    })
    assert.deepEqual(signingNotices(), [])
    master.projects.removeApp(admin, 'edge', 'app.example.stranger')
    master.projects.removeApp(admin, 'edge', 'app.example.coin')
    web.teams.pop()
  })

  it('U8.19 App Store Connect refusing the switch to a team leaves the Apple ID signed in, with a notice for that team, until a setup succeeds', async () => {
    const master = c.master.master!
    await master.settings.set(admin, 'apple', {
      teams: { ABCDE12345: { ...connectKey, name: 'Example Team' } },
    })
    master.appleSigning.setupSucceeded('ZYXWV98765')
    web.current = 1
    web.refuseSwitch = 401
    web.switchReason = 'Switching is refused'
    const from = web.calls.length
    await signInTrusted()
    await settled(from)
    await c.until(
      () => signingNotices().some((notice) => notice.includes('ZYXWV98765')),
      20_000,
      'the team’s notice',
    )
    assert.equal(master.apple.status().state, 'signedIn')
    assert.deepEqual(signingNotices(), [
      'Signing for Other Team (ZYXWV98765) is not set up: App Store Connect refused to switch the session to this team (401: Forbidden: Switching is refused)',
    ])
    const page = await settingsPage()
    assert.equal(page.signedIn, true)
    assert.match(page.failures.ZYXWV98765, /refused to switch/)
    // Once Apple switches, the team's button sets it up and the notice goes.
    web.refuseSwitch = undefined
    web.switchReason = undefined
    const fresh = { ...fakeConnectKey(), keyId: 'FRESHKEY12' }
    connect.teamKeys.push({ team: 'ZYXWV98765', key: fresh })
    web.nextKeys.length = 0
    web.nextKeys.push({ keyId: fresh.keyId, privateKey: fresh.privateKey })
    const made = await c.api('POST', '/api/v2/apple/setup', {
      team: 'ZYXWV98765',
    })
    assert.equal(made.status, 200, made.text)
    assert.deepEqual(signingNotices(), [])
  })

  it('U8.20 a team set up once the session has lapsed says the session lapsed', async () => {
    const master = c.master.master!
    web.refuse = 401
    await assert.rejects(master.appleSetup.teams(), /The Apple session ended/)
    web.refuse = undefined
    assert.equal(master.apple.status().state, 'expired')
    const refused = await c.api('POST', '/api/v2/apple/setup', {
      team: 'ZYXWV98765',
    })
    assert.equal(refused.status, 400)
    assert.match(
      refused.text,
      new RegExp(
        `The Apple ID session for ${appleId} has lapsed: sign in again`,
      ),
    )
  })

  it('U8.23 a sign-in sets up by itself the one team App Store Connect lists, though the developer site lists another', async () => {
    const master = c.master.master!
    await master.settings.set(admin, 'apple', { teams: null })
    const other = web.teams.find((team) => team.teamId === 'ZYXWV98765')!
    other.inConnect = false
    const key = { ...fakeConnectKey(), keyId: 'DEFAULTK12' }
    connect.teamKeys.push({ team: 'ABCDE12345', key })
    web.nextKeys.length = 0
    web.nextKeys.push({ keyId: key.keyId, privateKey: key.privateKey })
    web.current = 1
    const from = web.calls.length
    await signInTrusted()
    await settled(from)
    const stored = (
      master.settings.value('apple') as {
        teams?: Record<string, { keyId: string }>
      }
    ).teams
    assert.equal(stored?.ABCDE12345?.keyId, 'DEFAULTK12')
    // The other, which an app ID uses, says why it is not set up.
    assert.deepEqual(signingNotices(), [
      'Signing for Other Team (ZYXWV98765) is not set up: App Store Connect lists no team for Other Team to this Apple ID: add the Apple ID to the team in App Store Connect’s Users and Access, then check signing again',
    ])
    // Another app ID for that team does not try it again; a sign-in or its button does.
    const calls = web.calls.length
    master.projects.addApp(admin, 'edge', {
      bundleId: 'app.example.other2',
      name: 'Other 2',
      platforms: ['ios'],
      apple: { team: 'ZYXWV98765' },
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.deepEqual(web.calls.slice(calls), [])
    master.projects.removeApp(admin, 'edge', 'app.example.other2')
    other.inConnect = true
  })

  it('U8.24 the teams read for one Apple ID are not used for another, or after signing out', async () => {
    const master = c.master.master!
    const missing = (): string[] =>
      signingNotices().filter((notice) => notice.includes('NEWTM12345'))
    let from = web.calls.length
    await signInTrusted()
    await settled(from)
    const add = (): void => {
      master.projects.addApp(admin, 'edge', {
        bundleId: 'app.example.newteam',
        name: 'New Team',
        platforms: ['ios'],
        apple: { team: 'NEWTM12345' },
      })
    }
    // Read for this Apple ID, which is not in the team: a notice.
    add()
    assert.equal(missing().length, 1)
    master.projects.removeApp(admin, 'edge', 'app.example.newteam')
    assert.deepEqual(missing(), [])
    // Signed out, the teams are not known: no notice.
    await master.apple.signOut()
    add()
    assert.deepEqual(missing(), [])
    master.projects.removeApp(admin, 'edge', 'app.example.newteam')
    // A sign-in whose teams cannot be read knows them no better.
    web.refuse = 403
    web.refusePath = /listTeams/
    from = web.calls.length
    await signInTrusted()
    await c.until(
      () => signingNotices().some((notice) => /could not read/.test(notice)),
      20_000,
      'the teams notice',
    )
    web.refuse = undefined
    web.refusePath = undefined
    add()
    assert.deepEqual(missing(), [])
    master.projects.removeApp(admin, 'edge', 'app.example.newteam')
  })

  it('U8.25 after a restart with the Apple ID signed in, the first read of its teams finds a team it is not in, once', async () => {
    let from = web.calls.length
    await signInTrusted()
    await settled(from)
    await c.restartMaster()
    const master = c.master.master!
    assert.equal(master.apple.status().state, 'signedIn')
    const missing = (): string[] =>
      signingNotices().filter((notice) => notice.includes('RSTRT12345'))
    assert.deepEqual(missing(), [])
    const reads = (): number =>
      web.calls.filter(
        (call) =>
          call === 'POST /services-account/QH65B2/account/listTeams.action',
      ).length
    // The teams are not known yet: the new team's setup reads them, and finds it missing.
    const before = reads()
    master.projects.addApp(admin, 'edge', {
      bundleId: 'app.example.restart',
      name: 'Restart',
      platforms: ['ios'],
      apple: { team: 'RSTRT12345' },
    })
    await c.until(() => missing().length === 1, 20_000, 'the notice')
    assert.equal(reads(), before + 1)
    assert.match(missing()[0]!, /is not in team RSTRT12345/)
    // Another app ID for it asks Apple nothing.
    from = web.calls.length
    master.projects.addApp(admin, 'edge', {
      bundleId: 'app.example.restart2',
      name: 'Restart 2',
      platforms: ['ios'],
      apple: { team: 'RSTRT12345' },
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.deepEqual(web.calls.slice(from), [])
    master.projects.removeApp(admin, 'edge', 'app.example.restart')
    master.projects.removeApp(admin, 'edge', 'app.example.restart2')
    assert.deepEqual(missing(), [])
  })
})

describe('Whose team key it is, on a master', function () {
  this.timeout(60_000)
  const appleId = 'builds@example.com'
  const password = 'Apple-Password-9'
  const admin = { role: 'admin' as const, label: 'paul' }
  const TEAM_A = 'ABCDE12345'
  const TEAM_B = 'FGHIJ67890'
  const keyA = fakeConnectKey()
  const keyB = { ...fakeConnectKey(), keyId: 'HANDKEYB01' }
  const apple = new FakeApple(appleId, password)
  const web = new FakeAppleWebSession()
  const connect = new FakeAppleConnect(keyA, TEAM_A)
  let c: Cluster
  before(async () => {
    await apple.start()
    await connect.start()
    connect.teamKeys.push({ team: TEAM_B, key: keyB })
    apple.web = web
    web.teams = [
      {
        providerId: 1,
        publicProviderId: keyA.issuerId,
        name: 'Team A',
        teamId: TEAM_A,
      },
      {
        providerId: 2,
        publicProviderId: keyB.issuerId,
        name: 'Team B',
        teamId: TEAM_B,
      },
    ]
    c = await cluster(
      mkdtempSync(
        path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'key-origin-'),
      ),
      {
        workers: [],
        master: { testEndpoints: true },
        masterOptions: { appleEndpoints: apple.endpoints },
      },
    )
    const master = c.master.master!
    // A's key is this master's by name; B's was entered by hand.
    web.keys.push(
      {
        id: keyA.keyId,
        nickname: master.appleSetup.keyName,
        active: true,
        team: 1,
        downloaded: true,
      },
      {
        id: keyB.keyId,
        nickname: 'Edge shared',
        active: true,
        team: 2,
        downloaded: true,
      },
    )
    // Both stored by hand, as PUT /api/v2/settings/apple stores them.
    const put = await c.api('PUT', '/api/v2/settings/apple', {
      endpoints: connect.endpoints,
      teams: {
        [TEAM_A]: { ...keyA, name: 'Team A' },
        [TEAM_B]: { ...keyB, name: 'Team B' },
      },
    })
    assert.equal(put.status, 200, put.text)
  })
  after(async () => {
    await c?.close()
    await connect.close()
    await apple.close()
  })

  const signInTrusted = async (): Promise<void> => {
    apple.twoFactor = false
    const from = web.calls.length
    const status = await c.master.master!.appleSignIn(admin, appleId, password)
    assert.equal(status.state, 'signedIn')
    await c.until(
      () =>
        web.calls
          .slice(from)
          .includes('POST /services-account/QH65B2/account/listTeams.action'),
      20_000,
      'the teams read',
    )
    await c.until(
      () => c.master.master!.appleTeamsInSetup().length === 0,
      20_000,
      'the team setups',
    )
  }
  const origins = async (): Promise<Record<string, string | undefined>> =>
    Object.fromEntries(
      ((await appleSigning(c.master.master!)).setup?.configured ?? []).map(
        (entry) => [entry.id, entry.keyOrigin],
      ),
    )
  const stored = (): Record<string, { keyId: string; createdByMason?: true }> =>
    c.master.master!.storedAppleTeams()
  const switches = (from: number): number =>
    web.calls.slice(from).filter((call) => call === 'POST /olympus/v1/session')
      .length
  const keyReads = (from: number): number =>
    web.calls.slice(from).filter((call) => call === 'GET /iris/v1/apiKeys')
      .length

  it('U16 signed out every hand-stored key is unknown; signed in each team’s key is read under its own team: this master’s name is mason, another is other; within 60 s Apple is not asked again', async () => {
    const master = c.master.master!
    assert.deepEqual(await keyOrigins(master, false), {
      [TEAM_A]: 'unknown',
      [TEAM_B]: 'unknown',
    })
    assert.equal((await appleSigning(master)).setup, undefined)
    await signInTrusted()
    const from = web.calls.length
    assert.deepEqual(await origins(), { [TEAM_A]: 'mason', [TEAM_B]: 'other' })
    assert.equal(keyReads(from), 2)
    assert(switches(from) >= 1)
    const again = web.calls.length
    assert.deepEqual(await origins(), { [TEAM_A]: 'mason', [TEAM_B]: 'other' })
    assert.equal(keyReads(again), 0)
    assert.equal(switches(again), 0)
    // A key the team no longer lists is not this master's.
    web.keys.find((key) => key.id === keyB.keyId)!.id = 'GONEKEYB01'
    await master.settings.set(admin, 'apple', { disconnected: [] })
    assert.deepEqual(await origins(), { [TEAM_A]: 'mason', [TEAM_B]: 'other' })
    web.keys.find((key) => key.id === 'GONEKEYB01')!.id = keyB.keyId
    // The teams cannot be read: nothing is known.
    web.refuse = 403
    web.refusePath = /listTeams/
    await master.settings.set(admin, 'apple', { disconnected: [] })
    assert.deepEqual(await keyOrigins(master, true), {
      [TEAM_A]: 'unknown',
      [TEAM_B]: 'unknown',
    })
    web.refuse = undefined
    web.refusePath = undefined
    await master.settings.set(admin, 'apple', { disconnected: [] })
  })

  it('U16 while a team is set up the page asks Apple nothing more; a read queued then runs after the setup', async () => {
    const master = c.master.master!
    let release!: () => void
    web.hold = {
      path: /^\/iris\/v1\/apiKeys$/,
      until: new Promise<void>((resolve) => {
        release = resolve
      }),
    }
    const from = web.calls.length
    const setup = master.setupAppleTeam(admin, TEAM_B)
    await c.until(
      () => keyReads(from) === 1 || undefined,
      20_000,
      'the setup reading its keys',
    )
    const during = web.calls.length
    // Nothing read since the area changed: unknown, and nothing asked.
    assert.deepEqual(await origins(), {
      [TEAM_A]: 'unknown',
      [TEAM_B]: 'unknown',
    })
    const queued = master.appleKeyNames()
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(switches(during), 0)
    assert.equal(keyReads(during), 0)
    web.hold = undefined
    release()
    const result = await setup
    assert.equal(result.key, 'kept')
    const names = await queued
    assert.equal(names[TEAM_B]?.[keyB.keyId], 'Edge shared')
    assert.equal(names[TEAM_A]?.[keyA.keyId], master.appleSetup.keyName)
    assert(keyReads(during) >= 2)
    // The read queued behind the setup is kept once it lands.
    const landed = web.calls.length
    assert.deepEqual(await origins(), { [TEAM_A]: 'mason', [TEAM_B]: 'other' })
    assert.equal(keyReads(landed), 0)
  })

  it('U16 while a setup with no team waits, the page asks Apple nothing more', async () => {
    const master = c.master.master!
    // Nothing read since the area changed, and only B in App Store
    // Connect: a setup with no team sets B up.
    await master.settings.set(admin, 'apple', { disconnected: [] })
    web.teams[0]!.inConnect = false
    let release!: () => void
    web.hold = {
      path: /^\/iris\/v1\/apiKeys$/,
      until: new Promise<void>((resolve) => {
        release = resolve
      }),
    }
    try {
      const from = web.calls.length
      const setup = master.setupAppleTeam(admin)
      await c.until(
        () => keyReads(from) === 1 || undefined,
        20_000,
        'the setup reading its keys',
      )
      const during = web.calls.length
      assert.deepEqual(await origins(), {
        [TEAM_A]: 'unknown',
        [TEAM_B]: 'unknown',
      })
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.equal(web.calls.length, during)
      web.hold = undefined
      release()
      const result = await setup
      assert.deepEqual(result.team, { id: TEAM_B, name: 'Team B' })
      assert.equal(result.key, 'kept')
    } finally {
      web.hold = undefined
      release()
      web.teams[0]!.inConnect = true
    }
  })

  it('U16 setup keeping a key this master made before Mason marked its own marks it now; a key entered by hand stays unmarked', async () => {
    const master = c.master.master!
    assert.equal(stored()[TEAM_A]!.createdByMason, undefined)
    const result = await master.setupAppleTeam(admin, TEAM_A)
    assert.equal(result.key, 'kept')
    assert.equal(stored()[TEAM_A]!.keyId, keyA.keyId)
    assert.equal(stored()[TEAM_A]!.createdByMason, true)
    assert.equal((await master.setupAppleTeam(admin, TEAM_B)).key, 'kept')
    assert.equal(stored()[TEAM_B]!.createdByMason, undefined)
  })

  it('U16 a key setup creates is stored as Mason’s through the apple area, and keeps the flag through another team’s new key', async () => {
    const master = c.master.master!
    // A's key is gone at Apple: setup replaces this master's key with a new one.
    const fresh = { ...fakeConnectKey(), keyId: 'NEWKEYA001' }
    fresh.issuerId = keyA.issuerId
    connect.teamKeys.push({ team: TEAM_A, key: fresh })
    web.keys.find((key) => key.id === keyA.keyId)!.active = false
    web.nextKeys.push({ keyId: fresh.keyId, privateKey: fresh.privateKey })
    const result = await master.setupAppleTeam(admin, TEAM_A)
    assert.equal(result.keyId, 'NEWKEYA001')
    assert.equal(stored()[TEAM_A]!.keyId, 'NEWKEYA001')
    assert.equal(stored()[TEAM_A]!.createdByMason, true)
    assert.equal(stored()[TEAM_B]!.createdByMason, undefined)
    // The API's read says so, and a GET-then-PUT keeps it.
    const shown = await c.api('GET', '/api/v2/settings/apple')
    assert.equal(shown.json.teams[TEAM_A].createdByMason, true)
    const put = await c.api('PUT', '/api/v2/settings/apple', {
      teams: Object.fromEntries(
        Object.entries(
          shown.json.teams as Record<string, Record<string, unknown>>,
        ).map(([team, entry]) => [
          team,
          { ...entry, privateKey: { keep: true } },
        ]),
      ),
    })
    assert.equal(put.status, 200, put.text)
    assert.equal(stored()[TEAM_A]!.createdByMason, true)
    assert.deepEqual(await origins(), { [TEAM_A]: 'mason', [TEAM_B]: 'other' })
  })

  it('U17 "Make this master its own key" needs the setup permission and the Apple ID; it revokes only this master’s keys and stores the new one as Mason’s', async () => {
    const master = c.master.master!
    const developer = master.keys.create(localOperator, {
      role: 'developer',
      name: 'own key developer',
    }).token
    const route = `/api/v2/apple/teams/${TEAM_B}/own-key`
    const refused = await c.api('POST', route, {}, developer)
    assert.equal(refused.status, 403, refused.text)
    // This master's earlier key for B, which the new one replaces.
    web.keys.push({
      id: 'OLDMASONB1',
      nickname: master.appleSetup.keyName,
      active: true,
      team: 2,
      downloaded: true,
    })
    // A disconnected team is left alone.
    await master.setAppleTeamConnected(admin, TEAM_B, false)
    const disconnected = await c.api('POST', route, {})
    assert.equal(disconnected.status, 409, disconnected.text)
    assert.match(
      disconnected.text,
      /Team B is disconnected from this master: connect it in Settings → Apple/,
    )
    await master.setAppleTeamConnected(admin, TEAM_B, true)
    // While it runs, the page asks Apple nothing more.
    let release!: () => void
    web.hold = {
      path: /^\/iris\/v1\/apiKeys$/,
      until: new Promise<void>((resolve) => {
        release = resolve
      }),
    }
    const from = web.calls.length
    const making = c.api('POST', route, {})
    await c.until(
      () => keyReads(from) === 1 || undefined,
      20_000,
      'the own-key run reading its keys',
    )
    const during = web.calls.length
    await origins()
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(web.calls.length, during)
    web.hold = undefined
    release()
    const made = await making
    assert.equal(made.status, 200, made.text)
    assert.deepEqual(made.json.team, { id: TEAM_B, name: 'Team B' })
    const created = web.keys.find((key) => key.id === made.json.keyId)!
    assert.equal(created.nickname, master.appleSetup.keyName)
    assert.equal(created.team, 2)
    assert.equal(web.keys.find((key) => key.id === 'OLDMASONB1')!.active, false)
    assert.equal(web.keys.find((key) => key.id === keyB.keyId)!.active, true)
    assert.equal(stored()[TEAM_B]!.keyId, made.json.keyId)
    assert.equal(stored()[TEAM_B]!.createdByMason, true)
    assert.equal(stored()[TEAM_A]!.createdByMason, true)
    assert.deepEqual(await origins(), { [TEAM_A]: 'mason', [TEAM_B]: 'mason' })
    assert.equal(
      master.database.db
        .prepare(
          "SELECT COUNT(*) AS n FROM audit WHERE action='apple.ownKey' AND target=?",
        )
        .get(TEAM_B)!.n,
      1,
    )
    // A team with no stored key, or that App Store Connect does not list.
    const unknown = await c.api(
      'POST',
      '/api/v2/apple/teams/ZZZZZ99999/own-key',
      {},
    )
    assert.equal(unknown.status, 404)
    assert.match(
      unknown.text,
      /No App Store Connect key is stored for team ZZZZZ99999/,
    )
    web.teams[1]!.inConnect = false
    const unlisted = await c.api('POST', route, {})
    assert.match(unlisted.text, /lists no team for Team B/)
    web.teams[1]!.inConnect = true
    // Signed out: 409.
    await master.apple.signOut()
    const signedOut = await c.api('POST', route, {})
    assert.equal(signedOut.status, 409)
    assert.match(signedOut.text, /Sign in to the Apple ID first/)
    assert.deepEqual(await keyOrigins(master, false), {
      [TEAM_A]: 'mason',
      [TEAM_B]: 'mason',
    })
  })
})
