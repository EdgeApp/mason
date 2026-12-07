import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  createCipheriv,
  createPublicKey,
  createVerify,
  pbkdf2Sync,
  randomBytes,
  X509Certificate,
} from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'mocha'
import { LinkError } from '../link/link.js'
import { zip } from '../upload/fixtures.test.js'
import { MasterDatabase } from '../master/database.js'
import { Settings, type SettingValue } from '../master/settings.js'
import {
  FakeAppleConnect,
  fakeConnectKey,
  fakeSigningCertificate,
} from '../test/fakeAppleConnect.js'
import {
  notarize,
  testflight,
  type DistributeContext,
} from '../worker/apple/distribute.js'
import { fileInput, matchDecrypt, kindOf, runTool } from './certificates.js'
import {
  AppStoreConnect,
  AppleApiError,
  asConnectKey,
  connectToken,
} from './connect.js'
import { capabilities, capabilitiesFor } from './capabilities.js'
import {
  profileType,
  signingPlatform,
  type DeveloperPortal,
  type StageProfile,
} from './profiles.js'
import { appleArea, AppleService } from './service.js'
import { stdinFailure, stoppableScript, stopped } from '../test/stdinError.js'

// Apple's request bodies are read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any
const TEAM = 'ABCDE12345'
const root = (name: string): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), name))
const instant = async (): Promise<void> => undefined

/** A `.p12` of a fake signing certificate, as Keychain Access exports one. */
function p12(
  name: string,
  password: string,
  days = 365,
): { file: Buffer; sha1: string } {
  const made = fakeSigningCertificate(name, TEAM, { days })
  const dir = mkdtempSync(
    path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'p12-'),
  )
  writeFileSync(
    path.join(dir, 'identity.pem'),
    made.privateKey! + made.certificate,
  )
  execFileSync(
    'openssl',
    [
      'pkcs12',
      '-export',
      '-in',
      'identity.pem',
      '-out',
      'identity.p12',
      '-passout',
      `pass:${password}`,
    ],
    { cwd: dir, stdio: ['pipe', 'pipe', 'ignore'] },
  )
  return {
    file: readFileSync(path.join(dir, 'identity.p12')),
    sha1: new X509Certificate(made.certificate).fingerprint.replaceAll(':', ''),
  }
}

/** A minimal IPA: an app's Info.plist inside Payload. */
function ipa(bundleId: string, version: string, buildNumber: string): Buffer {
  const fields = {
    CFBundleIdentifier: bundleId,
    CFBundleShortVersionString: version,
    CFBundleVersion: buildNumber,
  }
  const plist = Buffer.from(
    '<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>' +
      Object.entries(fields)
        .map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
        .join('') +
      '</dict></plist>',
  )
  return zip([['Payload/App.app/Info.plist', plist]])
}

/** Encrypts a file the way Fastlane Match version 2 does. */
function matchEncrypt(data: Buffer, passphrase: string): string {
  const salt = randomBytes(8)
  const material = pbkdf2Sync(passphrase, salt, 10_000, 68, 'sha256')
  const cipher = createCipheriv(
    'aes-256-gcm',
    material.subarray(0, 32),
    material.subarray(32, 44),
  )
  cipher.setAAD(material.subarray(44))
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()])
  return Buffer.concat([
    Buffer.from('match_encrypted_v2__'),
    salt,
    cipher.getAuthTag(),
    encrypted,
  ]).toString('base64')
}

describe('Apple on the master', function () {
  this.timeout(120_000)
  const key = fakeConnectKey()
  const apple = new FakeAppleConnect(key, TEAM)
  let clock = Date.now()
  let database: MasterDatabase
  let settings: Settings
  let service: AppleService
  let portalSignedIn = true
  let csrf: Record<string, string> | undefined
  before(async () => {
    await apple.start()
    database = new MasterDatabase(new DatabaseSync(':memory:'), () => clock)
    settings = new Settings(database)
    settings.register('apple', appleArea(true))
    const dir = root('apple-master-')
    service = new AppleService(database, {
      setting: (): SettingValue | undefined => settings.value('apple'),
      testEndpoints: true,
      sleep: instant,
      scratch: dir,
      // The developer site with an Apple ID session: the fake's cookie.
      portal: (): DeveloperPortal | undefined =>
        portalSignedIn
          ? {
              base: apple.origin,
              // The session's CSRF tokens, from the site's last answer.
              request: async (url, init): Promise<Response> => {
                const response = await fetch(url, {
                  method: init.method ?? 'GET',
                  headers: {
                    ...init.headers,
                    ...csrf,
                    cookie: 'myacinfo=fake-session',
                  },
                  ...(init.body == null
                    ? {}
                    : { body: JSON.stringify(init.body) }),
                })
                const token = response.headers.get('csrf')
                const stamp = response.headers.get('csrf_ts')
                if (token != null && stamp != null)
                  csrf = { csrf: token, csrf_ts: stamp }
                return response
              },
              tokens: (): boolean => csrf != null,
            }
          : undefined,
      clone: async (repository, branch, into): Promise<void> => {
        execFileSync('git', [
          'clone',
          '-q',
          '--branch',
          branch,
          repository,
          into,
        ])
      },
    })
    await settings.set({ role: 'admin', label: 'test' }, 'apple', {
      teams: { [TEAM]: { ...key, name: 'Fake Team' } },
      endpoints: apple.endpoints,
    })
  })
  after(async () => {
    await apple.close()
  })

  it('U14.1 signs ES256 JWTs for App Store Connect, pages lists, backs off on 429 and never puts the key in an error', async () => {
    const token = connectToken(key, Date.UTC(2026, 9, 21))
    const [header, claims, signature] = token.split('.') as [
      string,
      string,
      string,
    ]
    assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), {
      alg: 'ES256',
      kid: key.keyId,
      typ: 'JWT',
    })
    const payload = JSON.parse(
      Buffer.from(claims, 'base64url').toString(),
    ) as Record<string, number | string>
    assert.equal(payload.aud, 'appstoreconnect-v1')
    assert.equal(payload.iss, key.issuerId)
    assert.equal(Number(payload.exp) - Number(payload.iat), 1200)
    assert(
      createVerify('sha256')
        .update(`${header}.${claims}`)
        .verify(
          { key: createPublicKey(key.privateKey), dsaEncoding: 'ieee-p1363' },
          Buffer.from(signature, 'base64url'),
        ),
    )
    const waits: number[] = []
    const client = new AppStoreConnect(key, {
      bases: apple.endpoints,
      now: (): number => clock,
      sleep: async (ms): Promise<void> => {
        waits.push(ms)
      },
    })
    // The token is reused until a minute before it expires.
    assert.equal(client.token(), client.token())
    const first = client.token()
    clock += 20 * 60_000
    assert.notEqual(client.token(), first)
    clock = Date.now()
    for (let i = 0; i < 5; i++)
      apple.addCertificate(
        fakeSigningCertificate(`Apple Development: Page ${i} (${TEAM})`, TEAM)
          .certificate,
      )
    apple.throttle = 1
    const all = await client.all('/v1/certificates')
    assert(all.length >= 5)
    assert.deepEqual(waits, [1000])
    const failing = new AppStoreConnect(key, {
      bases: apple.endpoints,
      sleep: instant,
      attempts: 2,
    })
    apple.throttle = 2
    await assert.rejects(
      failing.request('GET', '/v1/certificates'),
      (error: unknown) => {
        assert(error instanceof AppleApiError && error.status === 429)
        assert.doesNotMatch(error.message, /PRIVATE KEY|Bearer|eyJ/)
        return true
      },
    )
    const stranger = new AppStoreConnect(
      { ...fakeConnectKey(), keyId: key.keyId, issuerId: key.issuerId },
      { bases: apple.endpoints },
    )
    await assert.rejects(
      stranger.request('GET', '/v1/certificates'),
      /HTTP 401: Authentication credentials are missing/,
    )
    await assert.rejects(
      client.request('GET', '/v1/nothing'),
      /HTTP 404: Not found: GET \/v1\/nothing/,
    )
    assert.throws(() => asConnectKey({ ...key, issuerId: 'x' }), /issuer ID/)
    assert.throws(() => asConnectKey({ ...key, keyId: 'short' }), /key ID/)
    assert.throws(() => asConnectKey({ ...key, privateKey: 'nope' }), /\.p8/)
    const rsa = fakeSigningCertificate('x', TEAM).privateKey!
    assert.throws(
      () => asConnectKey({ ...key, privateKey: rsa }),
      /EC \(P-256\)/,
    )
  })

  it('U14.2 imports certificates from a .p12 and a Match repository and creates them with a CSR; keys stay on the master', async () => {
    const distribution = p12(
      `Apple Distribution: Fake Team (${TEAM})`,
      'p12-password',
    )
    const imported = await service.certificates.importP12(
      TEAM,
      distribution.file,
      'p12-password',
    )
    assert.equal(imported.kind, 'distribution')
    assert.equal(imported.sha1, distribution.sha1)
    assert.equal(imported.source, 'p12')
    assert.equal(imported.appleId, undefined)
    assert(!JSON.stringify(imported).includes('PRIVATE KEY'))
    await assert.rejects(
      service.certificates.importP12(TEAM, distribution.file, 'wrong'),
      /password is wrong/,
    )
    await assert.rejects(
      service.certificates.importP12(
        'ZZZZZ99999',
        distribution.file,
        'p12-password',
      ),
      /belongs to team ABCDE12345/,
    )
    // Apple lists it by serial number; the master finds its ID when it syncs.
    apple.addCertificate(service.certificates.identity(imported.id).certificate)
    await service.certificates.sync(TEAM)
    assert.match(
      service.certificates.current(TEAM, 'distribution')!.appleId!,
      /^CERT/,
    )
    // A Match repository: each certificate and its key, encrypted with the passphrase.
    const developerId = fakeSigningCertificate(
      `Developer ID Application: Fake Team (${TEAM})`,
      TEAM,
    )
    const repo = root('match-')
    const keyOnly = path.join(repo, 'key.pem')
    writeFileSync(keyOnly, developerId.privateKey!)
    execFileSync('openssl', [
      'pkcs12',
      '-export',
      '-nocerts',
      '-inkey',
      keyOnly,
      '-out',
      path.join(repo, 'key.p12'),
      '-passout',
      'pass:',
    ])
    mkdirSync(path.join(repo, 'certs', 'developer_id_application'), {
      recursive: true,
    })
    writeFileSync(
      path.join(repo, 'certs', 'developer_id_application', 'LJSF7LJU69.cer'),
      matchEncrypt(
        new X509Certificate(developerId.certificate).raw,
        'match-pass',
      ),
    )
    writeFileSync(
      path.join(repo, 'certs', 'developer_id_application', 'LJSF7LJU69.p12'),
      matchEncrypt(readFileSync(path.join(repo, 'key.p12')), 'match-pass'),
    )
    execFileSync('rm', [keyOnly, path.join(repo, 'key.p12')])
    execFileSync('git', ['init', '-q', '-b', 'master'], { cwd: repo })
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'],
      { cwd: repo },
    )
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'match'],
      { cwd: repo },
    )
    apple.addCertificate(developerId.certificate, 'LJSF7LJU69')
    const fromMatch = await service.certificates.importMatch(
      TEAM,
      repo,
      'match-pass',
    )
    assert.deepEqual(
      fromMatch.map((entry) => [entry.kind, entry.appleId, entry.source]),
      [['developerIdApplication', 'LJSF7LJU69', 'match']],
    )
    await assert.rejects(
      service.certificates.importMatch(TEAM, repo, 'wrong-pass'),
      /passphrase does not open/,
    )
    // Fastlane's own encryption, both versions, opens with Mason's.
    const fixtures = path.resolve('test/fixtures/match')
    const plain = readFileSync(path.join(fixtures, 'plain.txt'), 'utf8')
    for (const version of ['v1', 'v2'])
      assert.equal(
        matchDecrypt(
          readFileSync(path.join(fixtures, `${version}.txt`), 'utf8'),
          'fixture-passphrase',
        ).toString(),
        plain,
      )
    assert.throws(
      () => matchDecrypt(Buffer.from('plain').toString('base64'), 'x'),
      /Not a Fastlane Match file/,
    )
    // Created: a key generated here and a CSR sent to Apple.
    const created = await service.certificates.create(TEAM, 'development')
    assert.equal(created.kind, 'development')
    assert.equal(created.source, 'created')
    const csr = apple.calls.find(
      (call) => call.path === '/v1/certificates' && call.method === 'POST',
    )!
    assert.match(
      String(csr.body!.data.attributes.csrContent),
      /BEGIN CERTIFICATE REQUEST/,
    )
    assert(!JSON.stringify(apple.calls).includes('PRIVATE KEY'))
    assert.throws(() => kindOf('Some Other Cert'), /not a signing certificate/)
    // Nothing the host replicates carries a key: the certificates are not in the change log.
    assert.deepEqual(
      database.db
        .prepare(
          "SELECT entity FROM change_log WHERE entity LIKE '%apple%' OR entity LIKE '%certificate%'",
        )
        .all(),
      [],
    )
    assert(service.notices().length === 0)
    clock += 340 * 86_400_000
    assert.match(service.notices().join('\n'), /expires on/)
    clock = Date.now()
  })

  it('U14.3 makes profiles when missing and again at 14 days, on a new certificate, new capabilities or (ad hoc) new devices, deleting only the old one', async () => {
    apple.devices.push({
      type: 'devices',
      id: 'DEVICE1',
      attributes: { status: 'ENABLED', platform: 'IOS', deviceClass: 'IPHONE' },
    })
    const posts = (): number =>
      apple.calls.filter(
        (call) => call.path === '/v1/profiles' && call.method === 'POST',
      ).length
    const ensure = async (
      distribution: 'adHoc' | 'appStore',
      bundleId = 'app.example.signed',
    ): Promise<StageProfile> =>
      await service.profiles.ensure({
        team: TEAM,
        bundleId,
        distribution,
        platform: 'ios',
      })
    const first = await ensure('adHoc')
    assert.match(
      first.name,
      /^Mason AdHoc app\.example\.signed \d{14}-[0-9a-f]{4}$/,
    )
    assert.equal(posts(), 1)
    // The bundle ID was missing from the account, so it was made.
    assert(
      apple.calls.some(
        (call) => call.path === '/v1/bundleIds' && call.method === 'POST',
      ),
    )
    assert.deepEqual(await ensure('adHoc'), first)
    assert.equal(posts(), 1)
    // A new device changes the ad hoc profile, once the device list is asked again.
    apple.devices.push({
      type: 'devices',
      id: 'DEVICE2',
      attributes: { status: 'ENABLED', platform: 'IOS', deviceClass: 'IPAD' },
    })
    const appStore = await ensure('appStore')
    clock += 61 * 60_000
    const second = await ensure('adHoc')
    assert.notEqual(second.uuid, first.uuid)
    // The replaced profile is gone from Apple.
    assert(
      ![...apple.profiles.values()].some(
        (item) => item.attributes.uuid === first.uuid,
      ),
    )
    const deleted = apple.calls
      .filter((call) => call.method === 'DELETE')
      .map((call) => call.path)
    assert.equal(deleted.length, 1)
    // Devices never change an App Store profile.
    assert.deepEqual(await ensure('appStore'), appStore)
    // Expiring within 14 days.
    clock += 352 * 86_400_000
    const renewed = await ensure('appStore')
    assert.notEqual(renewed.uuid, appStore.uuid)
    clock = Date.now() + 2 * 60 * 60_000
    // A newer certificate replaces the profile's.
    // A renewed certificate expires later than the one it replaces.
    const newer = p12(`Apple Distribution: Fake Team (${TEAM})`, 'x', 400)
    const newerCert = await service.certificates.importP12(
      TEAM,
      newer.file,
      'x',
    )
    apple.addCertificate(
      service.certificates.identity(newerCert.id).certificate,
    )
    await service.certificates.sync(TEAM)
    const recertified = await ensure('appStore')
    assert.notEqual(recertified.uuid, renewed.uuid)
    // Capabilities from entitlements: added to the bundle ID, and the profile made again.
    assert.equal(
      await service.profiles.syncCapabilities(
        TEAM,
        'app.example.signed',
        {
          'aps-environment': 'production',
          'com.apple.security.application-groups': ['group.example'],
          'get-task-allow': false,
        },
        { platform: 'ios', distribution: 'appStore' },
      ),
      true,
    )
    assert.equal(
      await service.profiles.syncCapabilities(
        TEAM,
        'app.example.signed',
        { 'aps-environment': 'production' },
        { platform: 'ios', distribution: 'appStore' },
      ),
      false,
    )
    const withPush = await ensure('appStore')
    assert.notEqual(withPush.uuid, recertified.uuid)
    // A profile made by hand is never deleted; only Mason's own IDs are.
    for (const call of apple.calls.filter((entry) => entry.method === 'DELETE'))
      assert.match(call.path, /^\/v1\/profiles\/PROFILE/)
    assert.throws(
      () => profileType('adHoc', 'macos'),
      /no adHoc distribution for macos/,
    )
    assert.equal(profileType('developerId', 'macos'), 'MAC_APP_DIRECT')
    const developerId = await service.profiles.ensure({
      team: TEAM,
      bundleId: 'app.example.mac',
      distribution: 'developerId',
      platform: 'macos',
    })
    assert.match(developerId.name, /^Mason DeveloperID app\.example\.mac /)
    await assert.rejects(
      service.profiles.ensure({
        team: 'NOKEY00000',
        bundleId: 'x.y',
        distribution: 'adHoc',
        platform: 'ios',
      }),
      /no usable distribution certificate|no App Store Connect key/,
    )
  })

  it('U14.12 iOS profiles carry iPhones, iPads, iPods, watches and Vision Pros but no Apple TV; devices of no profiled class are logged once', async () => {
    const lines: string[] = []
    const logged = new AppleService(database, {
      setting: (): SettingValue | undefined => settings.value('apple'),
      testEndpoints: true,
      sleep: instant,
      scratch: root('apple-classes-'),
      log: (line): void => {
        lines.push(line)
      },
    })
    await logged.certificates.sync(TEAM)
    const before = apple.devices.splice(0)
    const device = (
      id: string,
      deviceClass: string | undefined,
      name: string,
    ): void => {
      apple.devices.push({
        type: 'devices',
        id,
        attributes: {
          status: 'ENABLED',
          platform: 'IOS',
          ...(deviceClass == null ? {} : { deviceClass }),
          name,
        },
      })
    }
    device('PHONE1', 'IPHONE', 'Phone one')
    device('PHONE2', 'IPHONE', 'Phone two')
    device('PAD1', 'IPAD', 'Pad')
    device('POD1', 'IPOD', 'Pod')
    device('TV1', 'APPLE_TV', 'Living Room')
    device('TV2', 'APPLE_TV', 'Den')
    device('WATCH1', 'APPLE_WATCH', 'Wrist')
    device('VISION1', 'APPLE_VISION_PRO', 'Goggles')
    device('ODD1', undefined, 'Mystery')
    try {
      // A list cached before device classes were kept, with an Apple TV in it, is not used.
      database.db
        .prepare('DELETE FROM apple_cache WHERE key=?')
        .run(`devices2:${TEAM}:ios`)
      database.db
        .prepare(
          'INSERT INTO apple_cache(key,value,fetched_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,fetched_at=excluded.fetched_at',
        )
        .run(`devices:${TEAM}:ios`, JSON.stringify(['PHONE1', 'TV1']), clock)
      const made = await logged.profiles.ensure({
        team: TEAM,
        bundleId: 'app.example.classes',
        distribution: 'adHoc',
        platform: 'ios',
      })
      const post = apple.calls
        .filter(
          (call) => call.path === '/v1/profiles' && call.method === 'POST',
        )
        .at(-1)!
      assert.equal(post.body!.data.attributes.profileType, 'IOS_APP_ADHOC')
      assert.deepEqual(
        (
          post.body!.data.relationships.devices.data as Array<{ id: string }>
        ).map((entry) => entry.id),
        ['PAD1', 'PHONE1', 'PHONE2', 'POD1', 'VISION1', 'WATCH1'],
      )
      assert.equal(
        [...apple.profiles.values()].find(
          (item) => item.attributes.uuid === made.uuid,
        )?.attributes.profileType,
        'IOS_APP_ADHOC',
      )
      assert.equal(
        database.db
          .prepare('SELECT 1 FROM apple_cache WHERE key=?')
          .get(`devices:${TEAM}:ios`),
        undefined,
      )
      assert.deepEqual(lines, [
        `Left 1 device of no class off iOS profiles for team ${TEAM}: Mystery`,
      ])
      // The same devices left out again are not logged again; a change is.
      await logged.profiles.devices(TEAM, 'ios', true)
      assert.equal(lines.length, 1)
      device('ODD2', 'APPLE_TOASTER', 'Toaster')
      await logged.profiles.devices(TEAM, 'ios', true)
      assert.equal(lines.length, 2)
      assert.match(
        lines[1]!,
        /^Left 1 device of no class and 1 APPLE_TOASTER device off iOS/,
      )
      // Apple TVs are tvOS's: a tvOS list logs nothing for the iPhones it leaves out.
      await logged.profiles.devices(TEAM, 'tvos', true)
      assert.equal(lines.length, 3)
      assert.match(
        lines[2]!,
        /^Left 1 device of no class and 1 APPLE_TOASTER device off tvOS profiles for team [A-Z0-9]+: Mystery, Toaster$/,
      )
      apple.devices.splice(4)
      await logged.profiles.devices(TEAM, 'ios', true)
      assert.equal(lines.length, 3)
      // Apple refuses an Apple TV on an iOS ad hoc profile, as Mason once sent it.
      const certificate = logged.certificates.current(TEAM, 'distribution')!
      device('TV4', 'APPLE_TV', 'Office')
      await assert.rejects(
        new AppStoreConnect(key, { bases: apple.endpoints }).request(
          'POST',
          '/v1/profiles',
          {
            data: {
              type: 'profiles',
              attributes: { name: 'by hand', profileType: 'IOS_APP_ADHOC' },
              relationships: {
                bundleId: { data: { type: 'bundleIds', id: 'x' } },
                certificates: {
                  data: [{ type: 'certificates', id: certificate.appleId }],
                },
                devices: {
                  data: [
                    { type: 'devices', id: 'PHONE1' },
                    { type: 'devices', id: 'TV4' },
                  ],
                },
              },
            },
          },
        ),
        (error: AppleApiError) =>
          error.status === 409 && /TV4 are not valid/.test(error.message),
      )
    } finally {
      apple.devices.splice(0, apple.devices.length, ...before)
    }
  })

  /** The worker's side of TestFlight and notarization, calling the master's handlers directly. */
  const distribute = (
    dir: string,
    drops = 0,
    kept: string[] = [],
  ): DistributeContext => {
    let dropped = 0
    return {
      dir,
      scratch: dir,
      sleep: instant,
      pollMs: 1,
      log: () => undefined,
      exec: async (file, args): Promise<{ code: number; output: string }> => {
        execs.push([file, ...args].join(' '))
        return { code: 0, output: '' }
      },
      keep: async (name): Promise<void> => {
        kept.push(name)
      },
      connected: async () => undefined,
      request: async <T>(
        method: string,
        params: Record<string, unknown>,
      ): Promise<T> => {
        if (method === 'apple.testflight.complete' && dropped < drops) {
          dropped++
          throw new LinkError('The master is not connected', 'closed')
        }
        if (method === 'apple.testflight.start')
          return (await service.testflight.start({
            job: 'job1',
            stage: 'ship',
            team: TEAM,
            bundleId: 'app.example.signed',
            platform: 'ios',
            fileName: String(params.fileName),
            fileSize: Number(params.fileSize),
            version: String(params.version),
            buildNumber: String(params.buildNumber),
            options: params.options as never,
          })) as T
        if (method === 'apple.testflight.complete')
          return (await service.testflight.complete(
            String(params.id),
            'job1',
          )) as T
        if (method === 'apple.testflight.status')
          return (await service.testflight.status(
            String(params.id),
            'job1',
          )) as T
        if (method === 'apple.notary.start')
          return (await service.notary.start({
            job: 'job1',
            stage: 'ship',
            team: TEAM,
            name: String(params.name),
            sha256: String(params.sha256),
          })) as T
        if (method === 'apple.notary.status')
          return (await service.notary.status(String(params.id), 'job1')) as T
        throw new Error(`unexpected ${method}`)
      },
    }
  }
  const execs: string[] = []

  it('U14.7 sends a TestFlight build through the build-upload API: pre-signed parts from the worker, the rest by the master, through a dropped link', async () => {
    const dir = root('testflight-')
    writeFileSync(
      path.join(dir, 'App.ipa'),
      ipa('app.example.signed', '2.1.0', '421'),
    )
    apple.apps.push({
      type: 'apps',
      id: 'APP1',
      attributes: { bundleId: 'app.example.signed' },
    })
    apple.groups.push(
      {
        type: 'betaGroups',
        id: 'GROUP1',
        app: 'APP1',
        attributes: { name: 'Internal', isInternalGroup: true },
      },
      {
        type: 'betaGroups',
        id: 'GROUP2',
        app: 'APP1',
        attributes: { name: 'Coaches', isInternalGroup: false },
      },
    )
    apple.processingPolls = 3
    // Apple answers 503 once while the build processes: the wait goes on.
    apple.failStatus = 1
    const result = await testflight(distribute(dir, 1), {
      path: 'App.ipa',
      whatToTest: 'New sign-in',
      groups: ['Internal', 'Coaches'],
      usesNonExemptEncryption: false,
    })
    assert.equal(result.version, '2.1.0')
    assert.equal(result.buildNumber, '421')
    assert.equal(apple.failStatus, 0)
    assert.equal(result.state, 'VALID')
    const build = apple.builds.get(result.buildId)!
    assert.deepEqual(build.groups, ['GROUP1', 'GROUP2'])
    assert.equal(build.attributes.usesNonExemptEncryption, false)
    assert.equal(build.localizations[0].attributes.whatsNew, 'New sign-in')
    assert.equal(build.autoNotifyEnabled, true)
    assert(
      apple.calls.some((call) => call.path === '/v1/betaAppReviewSubmissions'),
    )
    // The parts reached Apple whole, and the worker never saw the key.
    const parts = [...apple.uploaded.values()]
    assert.equal(
      Buffer.concat(parts).length,
      readFileSync(path.join(dir, 'App.ipa')).length,
    )
    // Asking again after it finished answers the same.
    const upload = [...apple.uploads.keys()][0]!
    assert.deepEqual(await service.testflight.status(upload, 'job1'), {
      state: 'done',
      result,
    })
    await assert.rejects(
      service.testflight.status(upload, 'other-job'),
      /No such TestFlight upload/,
    )
    // An unknown group and a missing app record are refused with Apple-facing reasons.
    writeFileSync(
      path.join(dir, 'Other.ipa'),
      ipa('app.example.signed', '2.1.0', '422'),
    )
    await assert.rejects(
      testflight(distribute(dir), { path: 'Other.ipa', groups: ['Nobody'] }),
      /No beta group named Nobody/,
    )
    await assert.rejects(
      service.testflight.start({
        job: 'job2',
        stage: 's',
        team: TEAM,
        bundleId: 'app.example.none',
        platform: 'ios',
        fileName: 'x.ipa',
        fileSize: 1,
        version: '1',
        buildNumber: '1',
        options: {},
      }),
      /no app record for app\.example\.none/,
    )
    await assert.rejects(
      testflight(distribute(dir), { path: '../outside.ipa' }),
      /outside the workspace/,
    )
    await assert.rejects(
      testflight(distribute(dir), { path: 'App.dmg' }),
      /an \.ipa or a \.pkg/,
    )
    // The app's Info.plist already answered export compliance: Mason leaves it.
    apple.declaredEncryption = false
    const patches = (): number =>
      apple.calls.filter(
        (call) =>
          call.method === 'PATCH' && call.path.startsWith('/v1/builds/'),
      ).length
    const before = patches()
    const declared = await testflight(distribute(dir), {
      path: 'App.ipa',
      groups: ['Internal'],
      usesNonExemptEncryption: false,
    })
    assert.equal(patches(), before)
    assert.deepEqual(apple.builds.get(declared.buildId)!.groups, ['GROUP1'])
    apple.declaredEncryption = undefined
    // Apple rejects the processed upload: the stage fails with Apple's reason.
    apple.rejectUpload = 'Missing required icon file.'
    await assert.rejects(
      testflight(distribute(dir), { path: 'App.ipa', groups: ['Internal'] }),
      /rejected the upload: Missing required icon file\./,
    )
  })

  it('U14.7 reads a .pkg’s version from the app inside it and sends a part again when Apple refuses it once', async () => {
    const dir = root('testflight-pkg-')
    writeFileSync(path.join(dir, 'App.pkg'), randomBytes(512))
    const context = distribute(dir)
    context.exec = async (
      file,
      args,
    ): Promise<{ code: number; output: string }> => {
      if (path.basename(file) === 'pkgutil') {
        const app = path.join(args.at(-1)!, 'Payload', 'Mac.app', 'Contents')
        mkdirSync(app, { recursive: true })
        writeFileSync(
          path.join(app, 'Info.plist'),
          JSON.stringify({
            CFBundleShortVersionString: '3.0',
            CFBundleVersion: '30',
          }),
        )
        return { code: 0, output: '' }
      }
      return { code: 0, output: readFileSync(args.at(-1)!, 'utf8') }
    }
    let refusals = 1
    context.fetch = async (url, init): Promise<Response> => {
      if (refusals-- > 0) return new Response('busy', { status: 503 })
      return await fetch(url, init)
    }
    const result = await testflight(context, {
      path: 'App.pkg',
      waitForProcessing: false,
    })
    assert.equal(result.version, '3.0')
    assert.equal(result.buildNumber, '30')
    assert.equal(result.state, 'PROCESSING')
    const failing = distribute(dir)
    failing.exec = async (): Promise<{ code: number; output: string }> => ({
      code: 1,
      output: '',
    })
    await assert.rejects(
      testflight(failing, { path: 'App.pkg' }),
      /pkgutil could not read/,
    )
    const stubborn = distribute(dir)
    stubborn.fetch = async (): Promise<Response> =>
      new Response('no', { status: 500 })
    writeFileSync(
      path.join(dir, 'Again.ipa'),
      ipa('app.example.signed', '2.1.0', '423'),
    )
    await assert.rejects(
      testflight(stubborn, { path: 'Again.ipa' }),
      /Apple refused a part of the upload: HTTP 500/,
    )
    const { spawnExec } = await import('../worker/apple/exec.js')
    const lines: string[] = []
    const ran = await spawnExec(
      '/bin/sh',
      ['-c', 'echo one; echo two >&2; printf three'],
      { cwd: dir, onLine: (line) => lines.push(line) },
    )
    assert.equal(ran.code, 0)
    assert.deepEqual(lines.sort(), ['one', 'three', 'two'])
    assert.equal(
      (await spawnExec('/bin/sh', ['-c', 'exit 3'], { cwd: dir })).code,
      3,
    )
    await assert.rejects(spawnExec('/no/such/tool', [], { cwd: dir }))
  })

  it('U14.8 notarizes through the notary API with single-submission credentials; a rejection keeps Apple’s log', async () => {
    const dir = root('notary-')
    writeFileSync(path.join(dir, 'App.dmg'), randomBytes(2048))
    execs.length = 0
    // An outage while the submission is checked is waited out.
    apple.failStatus = 1
    const accepted = await notarize(distribute(dir), { path: 'App.dmg' })
    assert.equal(accepted.status, 'accepted')
    assert.equal(apple.failStatus, 0)
    const upload = apple.s3.at(-1)!
    assert.equal(upload.size, 2048)
    assert.equal(upload.headers['x-amz-security-token'], 'fake-session-token')
    assert.deepEqual(execs, [
      `/usr/bin/xcrun stapler staple ${path.join(dir, 'App.dmg')}`,
    ])
    writeFileSync(path.join(dir, 'rejected.dmg'), randomBytes(16))
    const kept: string[] = []
    await assert.rejects(
      notarize(distribute(dir, 0, kept), {
        path: 'rejected.dmg',
        staple: false,
      }),
      /did not notarize it \(Invalid\)/,
    )
    assert.deepEqual(kept, ['notary-log'])
    assert.match(
      readFileSync(path.join(dir, 'notary-log.json'), 'utf8'),
      /not signed/,
    )
    await assert.rejects(
      notarize(distribute(dir), { path: 'App.ipa' }),
      /\.dmg, \.zip or \.pkg/,
    )
    await assert.rejects(
      service.notary.start({
        job: 'j',
        stage: 's',
        team: TEAM,
        name: 'x',
        sha256: 'nope',
      }),
      /SHA-256/,
    )
    await assert.rejects(
      service.notary.status('missing', 'job1'),
      /No such notary submission/,
    )
  })

  it('U14.11 an app ID with an Apple team gets its bundle IDs and each distribution’s profiles at once; a missing key or App Store Connect app record stays a notice until resolved', async () => {
    assert.deepEqual(
      await service.setupApp({
        id: 1,
        bundleId: 'app.example.plain',
        name: 'Plain',
        platforms: ['ios'],
      }),
      [],
    )
    const keyless = {
      id: 2,
      bundleId: 'app.example.keyless',
      name: 'Keyless',
      platforms: ['ios' as const],
      apple: { team: 'ZZZZZ99999', bundleIds: ['app.example.keyless'] },
    }
    assert.deepEqual(await service.setupApp(keyless), [
      'Team ZZZZZ99999 has no App Store Connect key',
    ])
    assert(service.incomplete(keyless))
    const app = {
      id: 3,
      bundleId: 'app.example.setup',
      name: 'Setup',
      platforms: ['ios' as const, 'macos' as const],
      apple: {
        team: TEAM,
        bundleIds: ['app.example.setup', 'app.example.setup.widgets'],
      },
    }
    const problems = await service.setupApp(app)
    assert.deepEqual(problems, [
      'App Store Connect has no app record for app.example.setup; create it there before sending builds to TestFlight',
    ])
    for (const bundleId of app.apple.bundleIds)
      assert(
        [...apple.bundleIds.values()].some(
          (item) => item.attributes.identifier === bundleId,
        ),
        bundleId,
      )
    const made = (bundleId: string): string[] =>
      service.profiles
        .list()
        .filter((profile) => profile.bundleId === bundleId)
        .map((profile) => profile.distribution)
        .sort()
    for (const bundleId of app.apple.bundleIds)
      assert.deepEqual(made(bundleId), [
        'adHoc',
        'appStore',
        'developerId',
        'development',
        'macAppStore',
      ])
    assert(service.notices().includes(problems[0]!))
    // Once the app record exists, setting the app up again clears the notice and makes nothing twice.
    const posts = apple.calls.filter(
      (call) => call.path === '/v1/profiles' && call.method === 'POST',
    ).length
    apple.apps.push({
      type: 'apps',
      id: 'APPSETUP',
      attributes: { bundleId: 'app.example.setup' },
    })
    assert.deepEqual(await service.setupApp(app), [])
    assert(!service.incomplete(app))
    assert.equal(
      apple.calls.filter(
        (call) => call.path === '/v1/profiles' && call.method === 'POST',
      ).length,
      posts,
    )
    assert(
      service
        .notices()
        .includes('Team ZZZZZ99999 has no App Store Connect key'),
    )
    assert(
      !service.notices().some((line) => line.includes('app.example.setup')),
    )
  })

  it('U14.14 an archive’s Declared Age Range is enabled through the developer site, API types through the API, and the bundle ID’s profiles are made again; settings, platforms, distributions, no session and an unknown key', async () => {
    const app = {
      id: 3,
      bundleId: 'app.example.setup',
      name: 'Setup',
      platforms: ['ios' as const, 'macos' as const],
      apple: {
        team: TEAM,
        bundleIds: ['app.example.setup', 'app.example.setup.widgets'],
      },
    }
    const iosProfiles = (): Record<string, string> =>
      Object.fromEntries(
        service.profiles
          .list()
          .filter(
            (profile) =>
              profile.bundleId === 'app.example.setup' &&
              profile.platform === 'ios',
          )
          .map((profile) => [profile.distribution, profile.uuid]),
      )
    const before = iosProfiles()
    assert.deepEqual(Object.keys(before).sort(), [
      'adHoc',
      'appStore',
      'development',
    ])
    // What reached Apple: the API's POSTs and the developer site's PATCHes.
    let seen = apple.calls.length
    const sent = (): { posted: Json[]; patched: Json[]; read?: Json[] } => {
      const calls = apple.calls.slice(seen)
      seen = apple.calls.length
      return {
        posted: calls
          .filter(
            (call) =>
              call.path === '/v1/bundleIdCapabilities' &&
              call.method === 'POST',
          )
          .map((call) => call.body!.data.attributes),
        patched: calls
          .filter(
            (call) =>
              call.path.startsWith('/services-account/') &&
              call.method === 'PATCH',
          )
          .map((call) => call.body!.data),
        // The developer site's reads, proxied as POSTs, where there were any.
        ...(calls.some(
          (call) =>
            call.path.startsWith('/services-account/') &&
            call.method === 'POST',
        )
          ? {
              read: calls
                .filter(
                  (call) =>
                    call.path.startsWith('/services-account/') &&
                    call.method !== 'PATCH',
                )
                .map((call) => [call.method, call.path, call.body]),
            }
          : {}),
      }
    }
    const capabilityOf = (data: Json): string =>
      data.relationships.bundleIdCapabilities.data[0].relationships.capability
        .data.id
    const bundle = [...apple.bundleIds.values()].find(
      (item) => item.attributes.identifier === 'app.example.setup',
    )!
    const enabledTypes = (): string[] => apple.capabilities.get(bundle.id) ?? []
    const sync = async (
      entitlements: Record<string, unknown>,
      platform: 'ios' | 'macos' | 'tvos' = 'ios',
      distribution: 'development' | 'adHoc' | 'appStore' = 'adHoc',
      warn?: (message: string) => void,
    ): Promise<boolean> =>
      await service.profiles.syncCapabilities(
        TEAM,
        'app.example.setup',
        entitlements,
        { platform, distribution, ...(warn == null ? {} : { warn }) },
      )
    // TeamStation's archive: Declared Age Range beside what Xcode adds.
    assert.equal(
      await sync({
        'application-identifier': `${TEAM}.app.example.setup`,
        'com.apple.developer.team-identifier': TEAM,
        'get-task-allow': false,
        'com.apple.developer.associated-domains': ['applinks:example.app'],
        'com.apple.developer.declared-age-range': true,
      }),
      true,
    )
    // The API took the type its enum lists; the developer site the other,
    // as Fastlane sends it. The session held no CSRF tokens yet, so the
    // bundle ID was read there first; its answer's tokens went with the PATCH.
    assert.deepEqual(sent(), {
      read: [
        [
          'POST',
          `/services-account/v1/bundleIds/${bundle.id}`,
          {
            urlEncodedQueryParams: 'fields%5BbundleIds%5D=seedId',
            teamId: TEAM,
          },
        ],
      ],
      posted: [{ capabilityType: 'ASSOCIATED_DOMAINS' }],
      patched: [
        {
          type: 'bundleIds',
          id: bundle.id,
          attributes: {
            permissions: { edit: true, delete: true },
            seedId: TEAM,
            teamId: TEAM,
          },
          relationships: {
            bundleIdCapabilities: {
              data: [
                {
                  type: 'bundleIdCapabilities',
                  attributes: { enabled: true, settings: [] },
                  relationships: {
                    capability: {
                      data: { type: 'capabilities', id: 'DECLARED_AGE_RANGE' },
                    },
                  },
                },
              ],
            },
          },
        },
      ],
    })
    assert(enabledTypes().includes('DECLARED_AGE_RANGE'))
    // Every distribution's profile is made again at its next ensure.
    await service.setupApp(app)
    const after = iosProfiles()
    for (const distribution of ['development', 'adHoc', 'appStore'])
      assert.notEqual(after[distribution], before[distribution], distribution)
    // Settings Apple needs: iCloud with CloudKit, the entitlement's data
    // protection level, Sign in with Apple as the primary App ID.
    sent()
    assert.equal(
      await sync({
        'com.apple.developer.icloud-services': ['CloudKit'],
        'com.apple.developer.icloud-container-identifiers': ['iCloud.example'],
        'com.apple.developer.default-data-protection':
          'NSFileProtectionCompleteUnlessOpen',
        'com.apple.developer.applesignin': ['Default'],
        'com.apple.developer.usernotifications.time-sensitive': true,
        'com.apple.developer.devicecheck.appattest-environment': 'production',
      }),
      true,
    )
    const settings = sent()
    assert.deepEqual(settings.posted, [
      {
        capabilityType: 'APPLE_ID_AUTH',
        settings: [
          {
            key: 'APPLE_ID_AUTH_APP_CONSENT',
            options: [{ key: 'PRIMARY_APP_CONSENT' }],
          },
        ],
      },
      {
        capabilityType: 'DATA_PROTECTION',
        settings: [
          {
            key: 'DATA_PROTECTION_PERMISSION_LEVEL',
            options: [{ key: 'PROTECTED_UNLESS_OPEN' }],
          },
        ],
      },
      {
        capabilityType: 'ICLOUD',
        settings: [{ key: 'ICLOUD_VERSION', options: [{ key: 'XCODE_6' }] }],
      },
    ])
    // With the tokens held, the PATCHes go at once.
    assert.equal(settings.read, undefined)
    assert.deepEqual(settings.patched.map(capabilityOf), [
      'APP_ATTEST',
      'USERNOTIFICATIONS_TIMESENSITIVE',
    ])
    // Tokens Apple no longer takes: refused, as Apple refuses a PATCH without them.
    csrf = { csrf: 'stale', csrf_ts: '1' }
    await assert.rejects(
      sync({ 'com.apple.developer.group-session': true }),
      /needs the Group Activities capability \(GROUP_ACTIVITIES\) .*HTTP 403: Forbidden: Invalid CSRF token$/,
    )
    // The refusal's answer carried fresh tokens, which the next PATCH sends.
    assert.equal(
      await sync({ 'com.apple.developer.group-session': true }),
      true,
    )
    sent()
    await assert.rejects(
      sync({
        'com.apple.developer.default-data-protection': 'NSFileSomething',
      }),
      /default-data-protection is NSFileSomething, not one of NSFileProtectionComplete/,
    )
    // An API type the API's enum has dropped goes through the developer site.
    apple.unlistedTypes.add('MAPS')
    assert.equal(
      await sync({ 'com.apple.developer.maps': true }, 'macos', 'appStore'),
      true,
    )
    const maps = sent()
    assert.deepEqual(maps.posted, [{ capabilityType: 'MAPS' }])
    assert.deepEqual(maps.patched.map(capabilityOf), ['MAPS'])
    apple.unlistedTypes.clear()
    // Without a signed-in Apple ID, or once its session ended, the developer
    // site's types fail naming the capability, the bundle ID and the remedy.
    portalSignedIn = false
    await assert.rejects(
      sync({
        'com.apple.developer.weatherkit': true,
        'com.apple.developer.homekit': true,
      }),
      /^Error: app\.example\.setup needs WeatherKit \(WEATHERKIT\) for com\.apple\.developer\.weatherkit, which only the developer site enables: enable WeatherKit for app\.example\.setup in the Apple Developer portal, or sign the Apple ID in on the master$/,
    )
    // The API's types are enabled all the same.
    assert(enabledTypes().includes('HOMEKIT'))
    // A build that signed already only warns.
    const unsigned: string[] = []
    assert.equal(
      await sync(
        { 'com.apple.developer.shared-with-you': true },
        'ios',
        'adHoc',
        (message) => unsigned.push(message),
      ),
      false,
    )
    assert.match(
      unsigned.join('\n'),
      /^app\.example\.setup needs Shared with You \(SHARED_WITH_YOU\) .*sign the Apple ID in on the master$/,
    )
    portalSignedIn = true
    apple.portalCookie = undefined
    await assert.rejects(
      sync({ 'com.apple.developer.weatherkit': true }),
      /the Apple ID session has ended: enable WeatherKit for app\.example\.setup in the Apple Developer portal, or sign the Apple ID in on the master$/,
    )
    apple.portalCookie = 'myacinfo=fake-session'
    assert(!enabledTypes().includes('WEATHERKIT'))
    // Entitlements no capability grants change nothing.
    sent()
    assert.equal(
      await sync({
        'keychain-access-groups': [`${TEAM}.*`],
        'beta-reports-active': true,
        'com.apple.security.app-sandbox': true,
        'com.apple.security.network.client': true,
        'com.apple.developer.family-controls': false,
        'com.apple.developer.maps': true,
      }),
      false,
    )
    assert.deepEqual(sent(), { posted: [], patched: [] })
    // An unknown key fails, naming it, before anything changes at Apple...
    await assert.rejects(
      sync({
        'com.apple.developer.weatherkit': true,
        'com.apple.developer.foo': true,
        'com.apple.developer.mail-client': true,
      }),
      /^Error: com\.apple\.developer\.foo, com\.apple\.developer\.mail-client need capabilities Mason cannot enable$/,
    )
    await assert.rejects(
      sync({ 'com.apple.developer.foo': true }),
      /^Error: com\.apple\.developer\.foo needs a capability Mason cannot enable$/,
    )
    assert.deepEqual(sent(), { posted: [], patched: [] })
    // ...unless the caller only warns: then the rest is enabled.
    const warnings: string[] = []
    assert.equal(
      await sync(
        {
          'com.apple.developer.weatherkit': true,
          'com.apple.developer.mail-client': true,
        },
        'ios',
        'adHoc',
        (message) => warnings.push(message),
      ),
      true,
    )
    assert.deepEqual(warnings, [
      'com.apple.developer.mail-client needs a capability Mason cannot enable',
    ])
    assert(enabledTypes().includes('WEATHERKIT'))
    // Platforms: User Management is a tvOS capability.
    assert.equal(
      await sync({
        'com.apple.developer.user-management': ['get-current-user'],
      }),
      false,
    )
    assert.equal(
      await sync(
        { 'com.apple.developer.user-management': ['get-current-user'] },
        'tvos',
      ),
      true,
    )
    // A capability Apple grants only on request: its refusal names it and the key.
    apple.refuseCapabilities.add('FAMILY_CONTROLS_DISTRIBUTION')
    const refused = await sync({
      'com.apple.developer.family-controls': true,
    }).catch((error: unknown) => error)
    assert(refused instanceof AppleApiError)
    assert.equal(refused.status, 403)
    assert.match(
      refused.message,
      /^app\.example\.setup needs the Family Controls \(Distribution\) capability \(FAMILY_CONTROLS_DISTRIBUTION\) for com\.apple\.developer\.family-controls, which Apple grants a team only on request: PATCH \/services-account\/v1\/bundleIds\/BUNDLE\d+: HTTP 403: Forbidden: .*not available for this team$/,
    )
    // Development profiles take the development-only Family Controls.
    assert.equal(
      await sync(
        { 'com.apple.developer.family-controls': true },
        'ios',
        'development',
      ),
      true,
    )
    assert(enabledTypes().includes('FAMILY_CONTROLS'))
    apple.refuseCapabilities.clear()
  })

  it('U14.14 every capability in the table is chosen for its entitlement on some platform and distribution, and the OpenAPI enum’s types are all there', () => {
    const chosen = new Set<string>()
    for (const entry of capabilities)
      for (const key of entry.keys)
        for (const platform of entry.platforms)
          for (const distribution of entry.distributions ?? [
            'development' as const,
            'adHoc' as const,
            'appStore' as const,
            'developerId' as const,
          ])
            for (const found of capabilitiesFor(
              {
                [key]:
                  key === 'com.apple.developer.default-data-protection'
                    ? 'NSFileProtectionComplete'
                    : entry.values?.[key] == null
                      ? true
                      : [entry.values[key].at(-1)],
              },
              platform,
              distribution,
            ).needed)
              chosen.add(found.type)
    // Two share a key and its values with a capability that wins over them.
    assert.deepEqual(
      capabilities
        .map((entry) => entry.type)
        .filter((type) => !chosen.has(type)),
      ['DRIVERKIT_USBTRANSPORT_VENDORPRODUCT', 'ONDEMANDINSTALL_EXTENSIONS'],
    )
    assert.equal(capabilities.length, 209)
    // App Store Connect API 4.5.1's CapabilityType enum, but In-App Purchase, which no entitlement needs.
    const enumTypes = [
      'ICLOUD',
      'GAME_CENTER',
      'PUSH_NOTIFICATIONS',
      'WALLET',
      'INTER_APP_AUDIO',
      'MAPS',
      'ASSOCIATED_DOMAINS',
      'PERSONAL_VPN',
      'APP_GROUPS',
      'HEALTHKIT',
      'HOMEKIT',
      'WIRELESS_ACCESSORY_CONFIGURATION',
      'APPLE_PAY',
      'DATA_PROTECTION',
      'SIRIKIT',
      'NETWORK_EXTENSIONS',
      'MULTIPATH',
      'HOT_SPOT',
      'NFC_TAG_READING',
      'CLASSKIT',
      'AUTOFILL_CREDENTIAL_PROVIDER',
      'ACCESS_WIFI_INFORMATION',
      'NETWORK_CUSTOM_PROTOCOL',
      'COREMEDIA_HLS_LOW_LATENCY',
      'SYSTEM_EXTENSION_INSTALL',
      'USER_MANAGEMENT',
      'APPLE_ID_AUTH',
    ]
    for (const type of enumTypes) assert(chosen.has(type), type)
    // Where several share a key, its value chooses.
    const one = (
      entitlements: Record<string, unknown>,
      distribution: 'development' | 'adHoc' = 'adHoc',
    ): string[] =>
      capabilitiesFor(entitlements, 'ios', distribution).needed.map(
        (entry) => entry.type,
      )
    assert.deepEqual(
      one({ 'com.apple.developer.healthkit.access': ['health-records'] }),
      ['HEALTHKIT'],
    )
    assert.deepEqual(
      one({
        'com.apple.developer.healthkit': true,
        'com.apple.developer.healthkit.access': ['verifiable-health-records'],
      }),
      ['HEALTHKIT', 'HEALTHKIT_ACCESS_VHR'],
    )
    assert.deepEqual(one({ 'com.apple.developer.user-fonts': ['app-usage'] }), [
      'FONT_INSTALLATION',
    ])
    assert.deepEqual(
      one({ 'com.apple.developer.user-fonts': ['font-enumeration'] }),
      ['FONTS_MANAGED'],
    )
    assert.deepEqual(
      one({
        'com.apple.developer.driverkit.family.audio': true,
      }),
      ['DRIVERKIT_FAMILY_AUDIO'],
    )
    assert.deepEqual(
      one(
        { 'com.apple.developer.driverkit.family.audio': true },
        'development',
      ),
      ['DRIVERKIT_FAMILY_AUDIO_PUB'],
    )
    // An unmatched value still finds the key's capability.
    assert.deepEqual(one({ 'com.apple.developer.user-fonts': ['other'] }), [
      'FONT_INSTALLATION',
    ])
    // HealthKit's value is a choice for its access key only.
    assert.deepEqual(
      capabilities.find((entry) => entry.type === 'HEALTHKIT')!.values,
      { 'com.apple.developer.healthkit.access': ['health-records'] },
    )
    // Sign in with Apple signs Developer ID apps too.
    assert.deepEqual(
      capabilitiesFor(
        { 'com.apple.developer.applesignin': ['Default'] },
        'macos',
        'developerId',
      ).needed.map((entry) => entry.type),
      ['APPLE_ID_AUTH'],
    )
    // Keys of one capability are reported together; unknown ones apart.
    assert.deepEqual(
      capabilitiesFor(
        {
          'aps-environment': 'production',
          'com.apple.developer.aps-environment': 'production',
          'com.apple.developer.carplay-maps': true,
        },
        'ios',
        'appStore',
      ),
      {
        needed: [
          {
            type: 'PUSH_NOTIFICATIONS',
            name: 'Push Notifications',
            keys: ['aps-environment', 'com.apple.developer.aps-environment'],
            requested: false,
          },
        ],
        unknown: ['com.apple.developer.carplay-maps'],
      },
    )
  })

  it('U14.13 tvOS apps: tvOS profiles carry only Apple TVs beside the same bundle ID’s iOS ones, stages sign for tvOS, TestFlight uploads say TV_OS', async () => {
    assert.equal(profileType('development', 'tvos'), 'TVOS_APP_DEVELOPMENT')
    assert.equal(profileType('adHoc', 'tvos'), 'TVOS_APP_ADHOC')
    assert.equal(profileType('appStore', 'tvos'), 'TVOS_APP_STORE')
    assert.throws(
      () => profileType('developerId', 'tvos'),
      /no developerId distribution for tvos/,
    )
    // Which platform a stage signs for.
    assert.equal(signingPlatform(['tvos'], 'adHoc'), 'tvos')
    assert.equal(signingPlatform(['ios', 'tvos'], 'adHoc'), 'ios')
    assert.equal(signingPlatform(['ios', 'tvos'], 'adHoc', 'tvos'), 'tvos')
    assert.equal(signingPlatform(['macos', 'tvos'], 'developerId'), 'macos')
    assert.equal(signingPlatform(['android'], 'development', 'tvos'), 'tvos')
    assert.throws(
      () => signingPlatform(['ios'], 'adHoc', 'tvos'),
      /apple\.platform tvos is not one of the app's platforms \(ios\)/,
    )
    assert.throws(
      () => signingPlatform(['macos'], 'developerId', 'tvos'),
      /A developerId build is for macOS, not tvos/,
    )
    const before = apple.devices.splice(0)
    for (const [id, deviceClass] of [
      ['PHONE9', 'IPHONE'],
      ['TV9', 'APPLE_TV'],
      ['WATCH9', 'APPLE_WATCH'],
    ] as const)
      apple.devices.push({
        type: 'devices',
        id,
        attributes: { status: 'ENABLED', platform: 'IOS', deviceClass },
      })
    for (const platform of ['ios', 'tvos'])
      database.db
        .prepare('DELETE FROM apple_cache WHERE key=?')
        .run(`devices2:${TEAM}:${platform}`)
    try {
      // One bundle ID for both, as universal purchase has it.
      const app = {
        id: 9,
        bundleId: 'app.example.tv',
        name: 'TV',
        platforms: ['ios' as const, 'tvos' as const],
        apple: { team: TEAM, bundleIds: ['app.example.tv'] },
      }
      apple.apps.push({
        type: 'apps',
        id: 'APPTV',
        attributes: { bundleId: 'app.example.tv' },
      })
      assert.deepEqual(await service.setupApp(app), [])
      const bundle = [...apple.bundleIds.values()].find(
        (item) => item.attributes.identifier === 'app.example.tv',
      )!
      // App Store Connect has no tvOS bundle ID platform: it is IOS.
      assert.equal(bundle.attributes.platform, 'IOS')
      assert.deepEqual(
        service.profiles
          .list()
          .filter((profile) => profile.bundleId === 'app.example.tv')
          .map((profile) => `${profile.platform} ${profile.distribution}`),
        [
          'ios adHoc',
          'tvos adHoc',
          'ios appStore',
          'tvos appStore',
          'ios development',
          'tvos development',
        ],
      )
      const posted = (type: string): Json =>
        apple.calls
          .filter(
            (call) =>
              call.path === '/v1/profiles' &&
              call.method === 'POST' &&
              call.body!.data.attributes.profileType === type,
          )
          .at(-1)!.body!.data
      const devices = (type: string): string[] =>
        (posted(type).relationships.devices.data as Array<{ id: string }>).map(
          (entry) => entry.id,
        )
      assert.deepEqual(devices('TVOS_APP_ADHOC'), ['TV9'])
      assert.deepEqual(devices('TVOS_APP_DEVELOPMENT'), ['TV9'])
      assert.deepEqual(devices('IOS_APP_ADHOC'), ['PHONE9', 'WATCH9'])
      assert.equal(posted('TVOS_APP_STORE').relationships.devices, undefined)
      assert.match(
        posted('TVOS_APP_ADHOC').attributes.name,
        /^Mason tvOS AdHoc app\.example\.tv \d{14}-[0-9a-f]{4}$/,
      )
      // A bundle ID for tvOS and macOS is universal.
      await service.profiles.bundleId(TEAM, 'app.example.tvmac', [
        'tvos',
        'macos',
      ])
      assert.equal(
        [...apple.bundleIds.values()].find(
          (item) => item.attributes.identifier === 'app.example.tvmac',
        )!.attributes.platform,
        'UNIVERSAL',
      )
      // A stage signs for tvOS when it says so, or when its app is tvOS only.
      const project = (apps: unknown[]): Json => ({ apps })
      const stage = (apple: Record<string, unknown>): Json => ({
        name: 'sign',
        apple,
      })
      const tv = await service.signing(
        project([app]),
        stage({ distribution: 'adHoc', platform: 'tvos' }),
      )
      assert.equal(tv.platform, 'tvos')
      assert.equal(
        tv.profiles[0]!.uuid,
        service.profiles
          .list()
          .find(
            (profile) =>
              profile.bundleId === 'app.example.tv' &&
              profile.platform === 'tvos' &&
              profile.distribution === 'adHoc',
          )!.uuid,
      )
      assert.equal(
        (
          await service.signing(
            project([app]),
            stage({ distribution: 'adHoc' }),
          )
        ).platform,
        'ios',
      )
      const only = { ...app, id: 10, platforms: ['tvos' as const] }
      assert.equal(
        (
          await service.signing(
            project([only]),
            stage({ distribution: 'appStore' }),
          )
        ).platform,
        'tvos',
      )
      // TestFlight takes a tvOS build as TV_OS.
      await service.testflight.start({
        job: 'jobtv',
        stage: 'ship',
        team: TEAM,
        bundleId: 'app.example.tv',
        platform: 'tvos',
        fileName: 'TV.ipa',
        fileSize: 10,
        version: '1.0',
        buildNumber: '7',
        options: {},
      })
      const upload = apple.calls
        .filter(
          (call) => call.path === '/v1/buildUploads' && call.method === 'POST',
        )
        .at(-1)!
      assert.equal(upload.body!.data.attributes.platform, 'TV_OS')
    } finally {
      apple.devices.splice(0, apple.devices.length, ...before)
    }
  })

  it('U14.10 Apple base URLs are refused without --test-endpoints and ignored with a warning when already stored', async () => {
    const strict = appleArea(false)
    await assert.rejects(
      Promise.resolve().then(() =>
        strict.validate({ endpoints: { api: 'http://fake' } }, undefined, {
          actor: { role: 'admin', label: 't' },
          now: 0,
        }),
      ),
      /--test-endpoints/,
    )
    const stored = { endpoints: { api: apple.origin } }
    const plain = new AppleService(database, {
      setting: (): SettingValue => stored,
      testEndpoints: false,
    })
    assert.equal(plain.bases().api, 'https://api.appstoreconnect.apple.com')
    assert.match(plain.startupWarnings()[0]!, /Ignoring the Apple base URLs/)
    assert.equal(service.bases().api, apple.origin)
    assert.deepEqual(service.startupWarnings(), [])
    // The private key is write-only and kept when an administrator keeps it.
    const shown = settings.get(
      { role: 'admin', label: 't' },
      'apple',
    ) as Record<string, Record<string, Record<string, unknown>>>
    assert.deepEqual(shown.teams![TEAM]!.privateKey, { set: true })
    await settings.set({ role: 'admin', label: 't' }, 'apple', {
      appleId: 'builds@example.com',
      teams: {
        [TEAM]: {
          issuerId: key.issuerId,
          keyId: key.keyId,
          privateKey: { keep: true },
        },
      },
    })
    assert.equal(service.teams().join(), TEAM)
    await assert.rejects(
      settings.set({ role: 'admin', label: 't' }, 'apple', {
        teams: { NEWTEAM123: { ...key, privateKey: { keep: true } } },
      }),
      /No stored key to keep/,
    )
    await assert.rejects(
      settings.set({ role: 'admin', label: 't' }, 'apple', {
        teams: { bad: key },
      }),
      /not an Apple team ID/,
    )
    await assert.rejects(
      settings.set({ role: 'admin', label: 't' }, 'apple', {
        appleId: 'not an email',
      }),
      /email address/,
    )
    await assert.rejects(
      settings.set({ role: 'admin', label: 't' }, 'apple', { teams: [] }),
      /maps team IDs/,
    )
    await assert.rejects(
      settings.set({ role: 'admin', label: 't' }, 'apple', {
        endpoints: { api: 'ftp://x' },
      }),
      /endpoints\.api is a URL/,
    )
    // A disconnected team keeps its key but gets no client; a change that leaves it out keeps it disconnected.
    await settings.set({ role: 'admin', label: 't' }, 'apple', {
      disconnected: [TEAM, TEAM],
    })
    assert.deepEqual(service.disconnected(), [TEAM])
    assert.equal(service.connect(TEAM), undefined)
    assert.equal(service.teams().join(), TEAM)
    await settings.set({ role: 'admin', label: 't' }, 'apple', {
      appleId: 'builds@example.com',
    })
    assert.deepEqual(service.disconnected(), [TEAM])
    await assert.rejects(
      settings.set({ role: 'admin', label: 't' }, 'apple', {
        disconnected: ['bad'],
      }),
      /disconnected lists Apple team IDs/,
    )
    await settings.set({ role: 'admin', label: 't' }, 'apple', {
      disconnected: [],
    })
    assert.deepEqual(service.disconnected(), [])
    assert.notEqual(service.connect(TEAM), undefined)
  })
})

describe('The team key’s development certificate and provenance', function () {
  this.timeout(60_000)
  const admin = { role: 'admin' as const, label: 'test' }
  const key = fakeConnectKey()
  const apple = new FakeAppleConnect(key, TEAM)
  let clock = Date.now()
  let settings: Settings
  let service: AppleService
  before(async () => {
    await apple.start()
    const database = new MasterDatabase(
      new DatabaseSync(':memory:'),
      () => clock,
    )
    settings = new Settings(database)
    settings.register('apple', appleArea(true))
    service = new AppleService(database, {
      setting: (): SettingValue | undefined => settings.value('apple'),
      testEndpoints: true,
      sleep: instant,
      scratch: root('apple-holder-'),
    })
    await settings.set(admin, 'apple', {
      teams: { [TEAM]: { ...key, name: 'Fake Team' } },
      endpoints: apple.endpoints,
    })
  })
  after(async () => {
    await apple.close()
  })

  it('U14 developmentHolder finds the key’s current development certificate among several; another key’s, a revoked or an expired one is not it', async () => {
    const holder = async (): ReturnType<
      typeof service.certificates.developmentHolder
    > => await service.certificates.developmentHolder(TEAM, key.keyId)
    const add = (
      name: string,
      uid: string,
      days = 365,
    ): ReturnType<typeof apple.addCertificate> =>
      apple.addCertificate(
        fakeSigningCertificate(name, TEAM, { uid, days }).certificate,
      )
    assert.equal(await holder(), undefined)
    // Another key's development certificate, and a distribution certificate of this key.
    add('Apple Development: Other Key (OTHER00001)', 'OTHERKEY01')
    add(`Apple Distribution: Fake Team (${TEAM})`, key.keyId)
    assert.equal(await holder(), undefined)
    // Revoked at Apple.
    add(
      'Apple Development: Revoked (REVOKED001)',
      key.keyId,
    ).attributes.activated = false
    assert.equal(await holder(), undefined)
    // Expired: one day long, read three days on.
    add('Apple Development: Expired (EXPIRED001)', key.keyId, 1)
    clock = Date.now() + 3 * 24 * 60 * 60 * 1000
    assert.equal(await holder(), undefined)
    clock = Date.now()
    const expired = await holder()
    assert.equal(expired?.name, 'Apple Development: Expired (EXPIRED001)')
    clock = Date.now() + 3 * 24 * 60 * 60 * 1000
    const current = add('Apple Development: Current (CURRENT001)', key.keyId)
    const found = await holder()
    clock = Date.now()
    assert.deepEqual(found, {
      id: current.id,
      name: 'Apple Development: Current (CURRENT001)',
      serial: current.attributes.serialNumber,
      expiresAt: Date.parse(current.attributes.expirationDate),
    })
    // A certificate whose content cannot be read is passed over.
    apple.certificates.set('BROKEN', {
      type: 'certificates',
      id: 'BROKEN',
      attributes: {
        certificateType: 'DEVELOPMENT',
        certificateContent: 'AAAA',
      },
    })
    assert.equal(
      (await holder())?.name,
      'Apple Development: Expired (EXPIRED001)',
    )
    // A team without a key has no holder to ask about.
    assert.equal(
      await service.certificates.developmentHolder('NOKEYTEAM0', key.keyId),
      undefined,
    )
    apple.certificates.clear()
  })

  it('U14 the fake answers a second development certificate for a key with Apple’s 409, and lists the first with the key’s ID', async () => {
    const made = await service.certificates.create(TEAM, 'development')
    await assert.rejects(
      service.certificates.create(TEAM, 'development'),
      (error: unknown) =>
        error instanceof AppleApiError &&
        error.status === 409 &&
        /You already have a current Development certificate/.test(
          error.message,
        ),
    )
    // Distribution certificates are not limited this way here.
    await service.certificates.create(TEAM, 'distribution')
    const found = await service.certificates.developmentHolder(TEAM, key.keyId)
    assert.equal(found?.serial, made.serial)
    apple.certificates.clear()
    // An older IOS_DEVELOPMENT certificate of the key holds it too.
    const older = apple.addCertificate(
      fakeSigningCertificate('iPhone Developer: Older (OLDER00001)', TEAM, {
        uid: key.keyId,
      }).certificate,
    )
    older.attributes.certificateType = 'IOS_DEVELOPMENT'
    await assert.rejects(
      service.certificates.create(TEAM, 'development'),
      (error: unknown) =>
        error instanceof AppleApiError && error.status === 409,
    )
    assert.equal(
      (await service.certificates.developmentHolder(TEAM, key.keyId))?.id,
      older.id,
    )
    apple.certificates.clear()
  })

  it('U16 the stored team keeps createdByMason while its key stays: a keep, a re-spread of the teams and a GET-then-PUT; a new keyId drops it; only true is stored', async () => {
    const other = fakeConnectKey()
    other.keyId = 'OTHERKEY02'
    const stored = (): Record<string, { createdByMason?: true }> =>
      (settings.value('apple') as { teams: Record<string, never> }).teams
    await settings.set(admin, 'apple', {
      teams: { [TEAM]: { ...key, name: 'Fake Team', createdByMason: true } },
    })
    assert.equal(stored()[TEAM]!.createdByMason, true)
    // A keep of the private key, without the flag.
    await settings.set(admin, 'apple', {
      teams: {
        [TEAM]: {
          issuerId: key.issuerId,
          keyId: key.keyId,
          privateKey: { keep: true },
        },
      },
    })
    assert.equal(stored()[TEAM]!.createdByMason, true)
    // Another team's setup spreads the stored teams and adds its own.
    await settings.set(admin, 'apple', {
      teams: { ...stored(), FGHIJ67890: { ...other, name: 'Other' } },
    })
    assert.equal(stored()[TEAM]!.createdByMason, true)
    assert.equal(stored().FGHIJ67890!.createdByMason, undefined)
    // The page's read-modify-write: the redacted value says it, and keeps it.
    const shown = settings.get(admin, 'apple') as {
      teams: Record<string, Record<string, unknown>>
    }
    assert.equal(shown.teams[TEAM]!.createdByMason, true)
    assert.equal(shown.teams.FGHIJ67890!.createdByMason, undefined)
    await settings.set(admin, 'apple', {
      teams: Object.fromEntries(
        Object.entries(shown.teams).map(([team, entry]) => [
          team,
          { ...entry, privateKey: { keep: true } },
        ]),
      ),
    })
    assert.equal(stored()[TEAM]!.createdByMason, true)
    // Any value but true is dropped.
    await settings.set(admin, 'apple', {
      teams: {
        ...stored(),
        FGHIJ67890: { ...other, name: 'Other', createdByMason: 'yes' },
      },
    })
    assert.equal(stored().FGHIJ67890!.createdByMason, undefined)
    // A new key for the team, without the flag: it is no longer Mason's.
    await settings.set(admin, 'apple', {
      teams: { ...stored(), [TEAM]: { ...other, name: 'Fake Team' } },
    })
    assert.equal(stored()[TEAM]!.createdByMason, undefined)
    await settings.set(admin, 'apple', {
      teams: { [TEAM]: { ...key, name: 'Fake Team' } },
    })
  })
})

describe('OpenSSL input', () => {
  it('U14.2 an argument naming /dev/stdin reads the input from a private file, removed afterwards', async () => {
    const scratch = path.join(root('openssl-'), 'scratch')
    let seen: { file: string; text: string; mode: number } | undefined
    const out = await fileInput(
      ['req', '-new', '-key', '/dev/stdin', '-subj', '/CN=x'],
      'PRIVATE KEY TEXT',
      scratch,
      async (args) => {
        const file = args[3]!
        assert.notEqual(file, '/dev/stdin')
        assert.deepEqual(args.slice(0, 3), ['req', '-new', '-key'])
        seen = {
          file,
          text: readFileSync(file, 'utf8'),
          mode: statSync(path.dirname(file)).mode & 0o777,
        }
        return Buffer.from('csr')
      },
    )
    assert.equal(out.toString(), 'csr')
    assert.equal(seen!.text, 'PRIVATE KEY TEXT')
    assert.equal(seen!.mode, 0o700)
    assert(!existsSync(seen!.file))
    await assert.rejects(
      fileInput(['x', '/dev/stdin'], 'k', scratch, async (args) => {
        seen = { file: args[1]!, text: '', mode: 0 }
        throw new Error('tool failed')
      }),
      /tool failed/,
    )
    assert(!existsSync(seen!.file), 'removed after a failure too')
  })

  it('U14.2 a tool that exits before reading a large input settles on its exit, with no uncaught EPIPE', async () => {
    const unread = 'y\n'.repeat(512 * 1024)
    assert.equal(
      (
        await runTool('/bin/sh', ['-c', 'echo done'], { input: unread })
      ).toString(),
      'done\n',
    )
    await assert.rejects(
      runTool('/bin/sh', ['-c', 'echo bad >&2; exit 3'], { input: unread }),
      /sh -c failed: bad/,
    )
  })

  it('U14.3 a tool whose stdin fails is stopped, and fails with that error once it has exited', async () => {
    const dir = root('stdin-')
    const input = 'tool input'
    const error = Object.assign(new Error('write EIO'), { code: 'EIO' })
    const undo = stdinFailure(dir, input, error)
    try {
      await assert.rejects(
        runTool('/bin/sh', ['-c', stoppableScript(dir)], { input }),
        (thrown) => {
          assert.strictEqual(thrown, error)
          assert(stopped(dir), 'the tool ended before runTool failed')
          return true
        },
      )
    } finally {
      undo()
    }
  })
})
