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
  testDevicesArea,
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
      wdaBundlePrefix: 'test.example',
      aiChecks: true,
      aiMaxBudgetUsdPerCall: 0,
      installAppHosts: ['Builds.Example.Test', 'builds.example.test', '[::1]'],
    })
    assert.deepEqual(saved, {
      leaseMaxMinutes: 60,
      reservationLeadHours: 2,
      appleTeam: 'ABCDE12345',
      wdaBundlePrefix: 'test.example',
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
      [{ wdaBundlePrefix: 'bad prefix' }, /reverse-DNS prefix/],
      [{ wdaBundlePrefix: 'a'.repeat(101) }, /reverse-DNS prefix/],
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
    // Unset team and prefix: left out.
    assert.deepEqual(
      await s.set(manager, 'testDevices', {
        appleTeam: '',
        wdaBundlePrefix: '',
      }),
      { ...TEST_DEVICES_DEFAULTS },
    )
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
