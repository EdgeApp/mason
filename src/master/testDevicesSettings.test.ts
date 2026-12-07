import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'mocha'
import { publishedSettings } from './changes.js'
import { MasterDatabase } from './database.js'
import { localOperator, type Actor } from './roles.js'
import { Settings } from './settings.js'
import {
  installAppHost,
  NO_BUNDLE_PREFIX,
  testDevicesArea,
  testDevicesContext,
  type TestDevicesContextSource,
  testSecretsArea,
  TEST_DEVICES_DEFAULTS,
  withoutScreen,
} from './testDevicesSettings.js'
import { workerAuthAreas } from './workerAuth.js'

const root = (): string =>
  mkdtempSync(path.join(realpathSync(process.env.MASON_TEST_ROOT!), 'tds-'))

function settings(used: Record<string, string> = {}): Settings {
  const database = new MasterDatabase(
    new DatabaseSync(path.join(root(), 'master.sqlite')),
  )
  const out = new Settings(database)
  out.register(
    'testDevices',
    testDevicesArea({ teams: () => ['ABCDE12345', 'FGHIJ67890'] }),
  )
  out.register('testSecrets', testSecretsArea({ usedBy: (name) => used[name] }))
  return out
}

const manager: Actor = { role: 'manager', label: 'key:manager' }
const developer: Actor = { role: 'developer', label: 'key:developer' }
const listed: Actor = {
  role: 'manager',
  label: 'key:k',
  keyId: 'k',
  permissions: ['settings.change', 'settings.read', 'testDevices.read'],
}

describe('The testDevices and testSecrets settings areas', function () {
  it('testDevices: the engine defaults until saved, its ranges, and a team that must be an Apple team', async () => {
    const s = settings()
    assert.deepEqual(s.get(localOperator, 'testDevices'), TEST_DEVICES_DEFAULTS)
    const saved = await s.set(manager, 'testDevices', {
      leaseMaxMinutes: 60,
      reservationLeadHours: 2,
      appleTeam: 'ABCDE12345',
      aiChecks: true,
      aiMaxBudgetUsdPerCall: 0,
      installAppHosts: ['Builds.Example.Test', 'builds.example.test', '[::1]'],
    })
    assert.deepEqual(saved, {
      leaseMaxMinutes: 60,
      reservationLeadHours: 2,
      appleTeam: 'ABCDE12345',
      aiChecks: true,
      aiMaxBudgetUsdPerCall: 0,
      installAppHosts: ['builds.example.test', '::1'],
    })
    const refused: Array<[unknown, RegExp]> = [
      [
        { leaseMaxMinutes: 0 },
        /leaseMaxMinutes is a whole number from 1 to 10080/,
      ],
      [{ leaseMaxMinutes: 10081 }, /from 1 to 10080/],
      [
        { reservationLeadHours: 1.5 },
        /reservationLeadHours is a whole number from 1 to 720/,
      ],
      [{ appleTeam: 'ZZZZZ00000' }, /is not one of the Apple teams/],
      [{ aiMaxBudgetUsdPerCall: -1 }, /must not be negative/],
      [{ aiChecks: 'yes' }, /aiChecks is true or false/],
      [
        { installAppHosts: ['https://builds.example.test'] },
        /is not a host name/,
      ],
      [{ installAppHosts: ['builds.example.test:443'] }, /is not a host name/],
      [{ installAppHosts: ['*.example.test'] }, /is not a host name/],
      [{ installAppHosts: 'builds.example.test' }, /lists host names/],
      [{ installAppHosts: Array(101).fill('a.test') }, /at most 100 hosts/],
      [{ other: 1 }, /have no field other/],
      [[], /Expected the testDevices settings object/],
    ]
    for (const [input, error] of refused)
      await assert.rejects(s.set(manager, 'testDevices', input), error)
    assert.equal(installAppHost('Host.Test ', 0), 'host.test')
    // Unset team: left out.
    assert.deepEqual(await s.set(manager, 'testDevices', { appleTeam: '' }), {
      ...TEST_DEVICES_DEFAULTS,
    })
    // testDevices.manage besides settings.change.
    await assert.rejects(
      s.set(developer, 'testDevices', {}),
      /Not allowed for the developer role/,
    )
    await assert.rejects(
      s.set(listed, 'testDevices', {}),
      /permission list does not include testDevices.manage/,
    )
  })

  it('testDevices: a WebDriverAgent bundle prefix is refused, and one stored before is never shown and dropped by the next save', async () => {
    const teams = ['ABCDE12345', 'FGHIJ67890']
    const database = new MasterDatabase(
      new DatabaseSync(path.join(root(), 'master.sqlite')),
    )
    const s = new Settings(database)
    s.register('testDevices', testDevicesArea({ teams: () => teams }))
    for (const prefix of ['com.example', '', null])
      await assert.rejects(
        s.set(manager, 'testDevices', { wdaBundlePrefix: prefix }),
        (error: Error) => error.message === NO_BUNDLE_PREFIX,
      )
    assert.equal(
      NO_BUNDLE_PREFIX,
      "wdaBundlePrefix is no longer a setting: WebDriverAgent's bundle id is <team id, lowercased>.mason.wda",
    )
    database.db
      .prepare(
        'INSERT INTO settings(area,value,updated_at,updated_by) VALUES(?,?,?,?)',
      )
      .run(
        'testDevices',
        JSON.stringify({
          ...TEST_DEVICES_DEFAULTS,
          appleTeam: 'ABCDE12345',
          wdaBundlePrefix: 'com.example',
        }),
        1,
        'test',
      )
    const read = s.get(manager, 'testDevices')
    assert.equal('wdaBundlePrefix' in read, false)
    assert.equal(read.appleTeam, 'ABCDE12345')
    // The page sends back what it read: the stored prefix is gone.
    await s.set(manager, 'testDevices', { ...read, leaseMaxMinutes: 60 })
    assert.deepEqual(s.value('testDevices'), {
      ...TEST_DEVICES_DEFAULTS,
      leaseMaxMinutes: 60,
      appleTeam: 'ABCDE12345',
    })
    // The chosen team's key removed: the same team is kept with a new
    // lease maximum, another team without a key is refused as before.
    teams.splice(0, 1)
    assert.deepEqual(
      await s.set(manager, 'testDevices', {
        ...read,
        leaseMaxMinutes: 90,
      }),
      {
        ...TEST_DEVICES_DEFAULTS,
        leaseMaxMinutes: 90,
        appleTeam: 'ABCDE12345',
      },
    )
    await assert.rejects(
      s.set(manager, 'testDevices', { appleTeam: 'ZZZZZ00000' }),
      /ZZZZZ00000 is not one of the Apple teams in Settings → Apple/,
    )
    // Changing away from the gone team leaves it unchosen for good.
    await s.set(manager, 'testDevices', { appleTeam: 'FGHIJ67890' })
    await assert.rejects(
      s.set(manager, 'testDevices', { appleTeam: 'ABCDE12345' }),
      /is not one of the Apple teams/,
    )
  })

  it('the Test devices context: stored teams ready, keyless Apple ID teams, a gone choice and the team WebDriverAgent falls back to', async () => {
    const source = (
      over: Partial<TestDevicesContextSource> = {},
    ): TestDevicesContextSource => ({
      storedTeams: () => ({
        FGHIJ67890: { name: 'Zeta' },
        ABCDE12345: { name: 'Edge' },
        KLMNO11111: {},
      }),
      chosen: () => undefined,
      signedIn: () => false,
      appleIdTeams: async () => [],
      ...over,
    })
    // Signed out: the stored teams only, by name (an unnamed one by its id).
    assert.deepEqual(await testDevicesContext(source()), {
      teams: [
        { id: 'ABCDE12345', name: 'Edge', state: 'ready' },
        { id: 'KLMNO11111', name: 'KLMNO11111', state: 'ready' },
        { id: 'FGHIJ67890', name: 'Zeta', state: 'ready' },
      ],
      signedIn: false,
      masonHosts: [],
    })
    // Signed in: the Apple ID's teams without a key, after them.
    const signedIn = source({
      storedTeams: () => ({ ABCDE12345: { name: 'Edge' } }),
      signedIn: () => true,
      appleIdTeams: async () => [
        { id: 'ABCDE12345', name: 'Edge' },
        { id: 'QRSTU22222', name: 'Lab' },
        { id: 'PQRST33333', name: 'Agency' },
      ],
    })
    assert.deepEqual(await testDevicesContext(signedIn), {
      teams: [
        { id: 'ABCDE12345', name: 'Edge', state: 'ready' },
        { id: 'PQRST33333', name: 'Agency', state: 'noKey' },
        { id: 'QRSTU22222', name: 'Lab', state: 'noKey' },
      ],
      automatic: { id: 'ABCDE12345', name: 'Edge' },
      signedIn: true,
      masonHosts: [],
    })
    // An Apple error leaves only the stored teams.
    assert.deepEqual(
      (
        await testDevicesContext({
          ...signedIn,
          appleIdTeams: async () => {
            throw new Error('Apple is down')
          },
        })
      ).teams,
      [{ id: 'ABCDE12345', name: 'Edge', state: 'ready' }],
    )
    // The only stored team, also the choice: an empty choice still signs
    // with it, so the empty option still names it.
    assert.deepEqual(
      (await testDevicesContext({ ...signedIn, chosen: () => 'ABCDE12345' }))
        .automatic,
      { id: 'ABCDE12345', name: 'Edge' },
    )
    // A chosen team among several: no automatic.
    assert.equal(
      (await testDevicesContext(source({ chosen: () => 'ABCDE12345' })))
        .automatic,
      undefined,
    )
    // A chosen team no longer stored is gone, with the only team as the fallback.
    assert.deepEqual(
      await testDevicesContext({
        ...signedIn,
        chosen: () => 'QRSTU22222',
      }),
      {
        teams: [
          { id: 'ABCDE12345', name: 'Edge', state: 'ready' },
          { id: 'PQRST33333', name: 'Agency', state: 'noKey' },
          { id: 'QRSTU22222', name: 'Lab', state: 'gone' },
        ],
        goneFallback: { id: 'ABCDE12345', name: 'Edge' },
        signedIn: true,
        masonHosts: [],
      },
    )
    // With several stored teams, or none, nothing falls back.
    const several = await testDevicesContext(
      source({ chosen: () => 'GONE000000' }),
    )
    assert.deepEqual(several.teams.at(-1), {
      id: 'GONE000000',
      name: 'GONE000000',
      state: 'gone',
    })
    assert.equal(several.goneFallback, undefined)
    assert.equal(several.automatic, undefined)
    assert.deepEqual(
      await testDevicesContext(source({ storedTeams: () => ({}) })),
      { teams: [], signedIn: false, masonHosts: [] },
    )
    // The cluster's Mason hosts, as the master lists them.
    assert.deepEqual(
      (
        await testDevicesContext(
          source({ masonHosts: () => ['kefir', 'mason.example.test'] }),
        )
      ).masonHosts,
      ['kefir', 'mason.example.test'],
    )
  })

  it('testSecrets: write-only values shown as set, kept with {keep: true}, a used shaping secret not deleted', async () => {
    const s = settings({ ROUTER_TOKEN: 'mldsa65:w/w-1' })
    const written = await s.set(manager, 'testSecrets', {
      screens: {
        'mldsa65:w': {
          vncPassword: 'vnc',
          macosPassword: 'mac',
          macosUser: 'lab',
        },
      },
      shaping: { ROUTER_TOKEN: 'router', SPARE: 'spare' },
      ai: { jev: 'jev-key' },
    })
    assert.deepEqual(written, {
      screens: {
        'mldsa65:w': {
          vncPassword: { set: true },
          macosPassword: { set: true },
          macosUser: 'lab',
        },
      },
      shaping: { ROUTER_TOKEN: { set: true }, SPARE: { set: true } },
      ai: { jev: { set: true } },
    })
    assert(!JSON.stringify(s.get(manager, 'testSecrets')).includes('router'))
    // Kept, changed and cleared in one write.
    await s.set(manager, 'testSecrets', {
      screens: {
        'mldsa65:w': { vncPassword: { keep: true }, macosPassword: 'mac-2' },
      },
      shaping: { ROUTER_TOKEN: { keep: true } },
      ai: { jev: { keep: true }, anthropic: 'anth' },
    })
    assert.deepEqual(s.value('testSecrets'), {
      screens: { 'mldsa65:w': { vncPassword: 'vnc', macosPassword: 'mac-2' } },
      shaping: { ROUTER_TOKEN: 'router' },
      ai: { jev: 'jev-key', anthropic: 'anth' },
    })
    await assert.rejects(
      s.set(manager, 'testSecrets', { shaping: {} }),
      /Secret ROUTER_TOKEN is used by mldsa65:w\/w-1/,
    )
    const refused: Array<[unknown, RegExp]> = [
      [{ shaping: { lower: 'x' } }, /is not a secret name/],
      [
        { shaping: { ROUTER_TOKEN: { keep: true }, NEW: { keep: true } } },
        /No stored value to keep/,
      ],
      [{ shaping: { ROUTER_TOKEN: 'a\nb' } }, /on one line/],
      [
        { screens: { 'mldsa65:w': { vncPassword: 'x' } } },
        /needs vncPassword and macosPassword/,
      ],
      [{ screens: { 'bad node': {} } }, /keyed by node fingerprints/],
      [
        {
          screens: {
            'mldsa65:w': {
              vncPassword: 'x',
              macosPassword: 'y',
              macosUser: 'a b',
            },
          },
        },
        /macOS account name/,
      ],
      [{ ai: { openai: 'x' } }, /ai has no field openai/],
      [{ shaping: [] }, /shaping is an object/],
      [{ other: {} }, /have no field other/],
    ]
    for (const [input, error] of refused)
      await assert.rejects(
        s.set(manager, 'testSecrets', {
          shaping: { ROUTER_TOKEN: { keep: true } },
          ...(input as object),
        }),
        error,
      )
    await assert.rejects(
      s.set(developer, 'testSecrets', {}),
      /Not allowed for the developer role/,
    )
    // A removed node's screen entry goes; a page open before that still
    // sends it as kept, and the rest of its save applies.
    assert.equal(
      withoutScreen(s.value('testSecrets'), 'mldsa65:gone'),
      undefined,
    )
    const without = withoutScreen(s.value('testSecrets'), 'mldsa65:w')
    assert.deepEqual(without, {
      screens: {},
      shaping: { ROUTER_TOKEN: 'router' },
      ai: { jev: 'jev-key', anthropic: 'anth' },
    })
    await s.set(localOperator, 'testSecrets', without!)
    await s.set(manager, 'testSecrets', {
      screens: {
        'mldsa65:w': {
          vncPassword: { keep: true },
          macosPassword: { keep: true },
        },
      },
      shaping: { ROUTER_TOKEN: { keep: true } },
      ai: { jev: 'jev-2' },
    })
    assert.deepEqual(s.value('testSecrets'), {
      screens: {},
      shaping: { ROUTER_TOKEN: 'router' },
      ai: { jev: 'jev-2' },
    })
    // A new password beside a kept one that is not stored is still refused.
    await assert.rejects(
      s.set(manager, 'testSecrets', {
        screens: {
          'mldsa65:w': { vncPassword: { keep: true }, macosPassword: 'm' },
        },
        shaping: { ROUTER_TOKEN: { keep: true } },
      }),
      /No stored value to keep/,
    )
    // An empty area reads empty.
    assert.deepEqual(settings().get(localOperator, 'testSecrets'), {
      screens: {},
      shaping: {},
      ai: {},
    })
  })

  it('neither area reaches the host or the worker replica', () => {
    for (const area of ['testDevices', 'testSecrets']) {
      assert(!(publishedSettings as readonly string[]).includes(area), area)
      assert(!(workerAuthAreas as readonly string[]).includes(area), area)
    }
  })
})
