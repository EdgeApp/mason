import type {
  TestDevicesContext,
  TestDevicesSetting,
  TestDevicesTeam,
} from '../shared/api/testDevices.js'
import { keepSecret, type SettingsArea, type SettingValue } from './settings.js'

/** The engine's own defaults: `DefaultLeaseMax` 8 h, `DefaultReservationLead` 24 h. */
export const TEST_DEVICES_DEFAULTS: TestDevicesSetting = {
  leaseMaxMinutes: 480,
  reservationLeadHours: 24,
  aiChecks: false,
  installAppHosts: [],
}

/** A secret's name, as `{{secret:NAME}}` names it. */
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/

const integerIn = (
  value: unknown,
  field: string,
  low: number,
  high: number,
): number => {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < low ||
    value > high
  )
    throw new Error(`${field} is a whole number from ${low} to ${high}`)
  return value
}

/**
 * A host a url `installApp` may download from, as the engine's
 * `InstallApp.validate` reads it: a host name or IP, lowercased, without
 * scheme, port, path or wildcard.
 */
export function installAppHost(value: unknown, index: number): string {
  const raw = typeof value === 'string' ? value : ''
  const host = raw.trim().toLowerCase()
  const ipv6 = /^\[?[0-9a-f:.]+\]?$/.test(host) && host.includes(':')
  if (
    host === '' ||
    /[/@*?# \t]/.test(host) ||
    (host.includes(':') && !ipv6) ||
    host.length > 253
  )
    throw new Error(
      `installAppHosts[${index}] ${JSON.stringify(raw)} is not a host name: give it without scheme, port, path or wildcard`,
    )
  return host.replace(/^\[|\]$/g, '')
}

/** What a `PUT` of a WebDriverAgent bundle prefix is answered. */
export const NO_BUNDLE_PREFIX =
  "wdaBundlePrefix is no longer a setting: WebDriverAgent's bundle id is <team id, lowercased>.mason.wda"

const TEST_DEVICES_FIELDS = [
  'leaseMaxMinutes',
  'reservationLeadHours',
  'appleTeam',
  'aiChecks',
  'aiMaxBudgetUsdPerCall',
  'installAppHosts',
]

/** A stored value without the fields the area no longer has (`wdaBundlePrefix`). */
export const currentTestDevices = (value: SettingValue): SettingValue =>
  Object.fromEntries(
    Object.entries(value).filter(([field]) =>
      TEST_DEVICES_FIELDS.includes(field),
    ),
  )

/**
 * The `testDevices` area: the engine settings every node gets in its
 * configuration. Changing it needs `testDevices.manage` besides
 * `settings.change`. `appleTeam` must be one of the `apple` area's teams,
 * or the team already stored (a team whose key was since removed is kept
 * until changed, never newly chosen).
 */
export function testDevicesArea(options: {
  teams: () => string[]
  changed?: () => void
}): SettingsArea {
  return {
    permission: 'testDevices.manage',
    defaults: { ...TEST_DEVICES_DEFAULTS },
    validate: (input, previous): SettingValue => {
      if (input == null || typeof input !== 'object' || Array.isArray(input))
        throw new Error('Expected the testDevices settings object')
      const value = input as Record<string, unknown>
      for (const field of Object.keys(value)) {
        if (field === 'wdaBundlePrefix') throw new Error(NO_BUNDLE_PREFIX)
        if (!TEST_DEVICES_FIELDS.includes(field))
          throw new Error(
            `The testDevices settings have no field ${field.slice(0, 40)}`,
          )
      }
      const out: SettingValue = {
        leaseMaxMinutes: integerIn(
          value.leaseMaxMinutes ?? TEST_DEVICES_DEFAULTS.leaseMaxMinutes,
          'leaseMaxMinutes',
          1,
          10080,
        ),
        reservationLeadHours: integerIn(
          value.reservationLeadHours ??
            TEST_DEVICES_DEFAULTS.reservationLeadHours,
          'reservationLeadHours',
          1,
          720,
        ),
        aiChecks: value.aiChecks ?? false,
      }
      if (typeof out.aiChecks !== 'boolean')
        throw new Error('aiChecks is true or false')
      if (value.appleTeam != null && value.appleTeam !== '') {
        if (
          typeof value.appleTeam !== 'string' ||
          (!options.teams().includes(value.appleTeam) &&
            value.appleTeam !== previous?.appleTeam)
        )
          throw new Error(
            `${String(value.appleTeam).slice(0, 40)} is not one of the Apple teams in Settings → Apple`,
          )
        out.appleTeam = value.appleTeam
      }
      if (value.aiMaxBudgetUsdPerCall != null) {
        const budget = value.aiMaxBudgetUsdPerCall
        if (
          typeof budget !== 'number' ||
          !Number.isFinite(budget) ||
          budget < 0
        )
          throw new Error('aiMaxBudgetUsdPerCall must not be negative')
        out.aiMaxBudgetUsdPerCall = budget
      }
      const hosts = value.installAppHosts ?? []
      if (!Array.isArray(hosts))
        throw new Error('installAppHosts lists host names')
      if (hosts.length > 100)
        throw new Error('installAppHosts lists at most 100 hosts')
      out.installAppHosts = [
        ...new Set(hosts.map((host, i) => installAppHost(host, i))),
      ]
      return out
    },
    // A WebDriverAgent bundle prefix stored before it was refused is never shown.
    redact: currentTestDevices,
    ...(options.changed == null ? {} : { changed: options.changed }),
  }
}

/** What `testDevicesContext` reads from the master. */
export interface TestDevicesContextSource {
  /** The `apple` area's teams with a stored key, by team ID. */
  storedTeams: () => Record<string, { name?: string }>
  /** The stored `testDevices.appleTeam`, if any. */
  chosen: () => string | undefined
  signedIn: () => boolean
  /** The signed-in Apple ID's teams; rejects when Apple cannot be read. */
  appleIdTeams: () => Promise<Array<{ id: string; name: string }>>
  /** This cluster's own Mason hosts (`Master.masonHosts`). */
  masonHosts?: () => string[]
}

/**
 * `GET /api/v2/test-devices/settings-context`: the teams the Apple team
 * picker offers. Stored-key teams are `ready`; while the Apple ID is
 * signed in, its other teams are `noKey` (an Apple error leaves them out);
 * a stored choice with no key any more is `gone`. `automatic` (what an
 * empty choice signs with, sent even while that team is the choice) and
 * `goneFallback` are the team `WdaSigning.team()` falls back to: the only
 * stored team. `masonHosts` are the hosts every node allows besides the
 * setting's.
 */
export async function testDevicesContext(
  source: TestDevicesContextSource,
): Promise<TestDevicesContext> {
  const stored = source.storedTeams()
  const byName = (
    a: { id: string; name: string },
    b: { id: string; name: string },
  ): number => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  const ready: TestDevicesTeam[] = Object.entries(stored)
    .map(([id, key]) => ({ id, name: key.name ?? id, state: 'ready' as const }))
    .sort(byName)
  const chosen = source.chosen()
  const gone = chosen != null && stored[chosen] == null
  const signedIn = source.signedIn()
  const listed = signedIn ? await source.appleIdTeams().catch(() => []) : []
  const noKey: TestDevicesTeam[] = listed
    .filter((team) => stored[team.id] == null && team.id !== chosen)
    .map((team) => ({
      id: team.id,
      name: team.name,
      state: 'noKey' as const,
    }))
    .sort(byName)
  const only =
    ready.length === 1 ? { id: ready[0]!.id, name: ready[0]!.name } : undefined
  const goneName = listed.find((team) => team.id === chosen)?.name ?? chosen
  return {
    teams: [
      ...ready,
      ...noKey,
      ...(gone
        ? [{ id: chosen, name: goneName!, state: 'gone' as const }]
        : []),
    ],
    ...(!gone && only != null ? { automatic: only } : {}),
    ...(gone && only != null ? { goneFallback: only } : {}),
    signedIn,
    masonHosts: source.masonHosts?.() ?? [],
  }
}

/** The stored `testSecrets` value: every secret in the clear, on the master only. */
export interface StoredTestSecrets {
  screens: Record<
    string,
    { vncPassword: string; macosPassword: string; macosUser?: string }
  >
  shaping: Record<string, string>
  ai: { jev?: string; anthropic?: string }
}

/** The stored value, with an empty area for none. */
export function storedTestSecrets(
  value: SettingValue | undefined,
): StoredTestSecrets {
  const v = (value ?? {}) as Partial<StoredTestSecrets>
  return {
    screens: v.screens ?? {},
    shaping: v.shaping ?? {},
    ai: v.ai ?? {},
  }
}

/**
 * The stored value without a node's screen entry (the node was removed),
 * or undefined when it has none.
 */
export function withoutScreen(
  value: SettingValue | undefined,
  fingerprint: string,
): SettingValue | undefined {
  const stored = storedTestSecrets(value)
  if (stored.screens[fingerprint] == null) return undefined
  return {
    ...stored,
    screens: Object.fromEntries(
      Object.entries(stored.screens).filter(([node]) => node !== fingerprint),
    ),
  } as unknown as SettingValue
}

const keeps = (value: unknown): boolean =>
  typeof value === 'object' &&
  value != null &&
  (value as { keep?: unknown }).keep === true

/** A secret's value: a non-empty string up to 16 KB, no control character but a tab. */
function secretValue(field: string): (value: unknown) => string {
  return (value) => {
    if (
      typeof value !== 'string' ||
      value === '' ||
      value.length > 16384 ||
      /[\u0000-\u0008\u000a-\u001f\u007f]/.test(value)
    )
      throw new Error(`${field} is a value up to 16 KB, on one line`)
    return value
  }
}

const objectOf = (
  value: unknown,
  field: string,
): Record<string, unknown> | undefined => {
  if (value == null) return undefined
  if (typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${field} is an object`)
  return value as Record<string, unknown>
}

/**
 * The `testSecrets` area: each node's screen credentials, the named
 * shaping secrets and the AI-check keys. Every value is write-only: a read
 * shows `{set: true}`, and a write keeps a stored value with `{keep:
 * true}`. Removing a shaping secret a device still names is refused. A
 * screen entry that only keeps passwords nothing stores is dropped: its
 * node was removed while the page that sends it was open.
 */
export function testSecretsArea(options: {
  /** The first `<node>/<device>` whose shaping names the secret, if any. */
  usedBy: (name: string) => string | undefined
  changed?: () => void
}): SettingsArea {
  const refuseUsed = (
    next: StoredTestSecrets,
    previous: StoredTestSecrets,
  ): void => {
    for (const name of Object.keys(previous.shaping)) {
      if (name in next.shaping) continue
      const user = options.usedBy(name)
      if (user != null) throw new Error(`Secret ${name} is used by ${user}`)
    }
  }
  return {
    permission: 'testDevices.manage',
    defaults: { screens: {}, shaping: {}, ai: {} },
    validate: (input, previous): SettingValue => {
      const value = objectOf(input, 'The testSecrets settings') ?? {}
      for (const field of Object.keys(value))
        if (!['screens', 'shaping', 'ai'].includes(field))
          throw new Error(
            `The testSecrets settings have no field ${field.slice(0, 40)}`,
          )
      const stored = storedTestSecrets(previous)
      const out: StoredTestSecrets = { screens: {}, shaping: {}, ai: {} }
      for (const [node, raw] of Object.entries(
        objectOf(value.screens, 'screens') ?? {},
      )) {
        if (!/^[A-Za-z0-9:+/=_-]{1,200}$/.test(node))
          throw new Error('screens is keyed by node fingerprints')
        const entry = objectOf(raw, `screens.${node}`) ?? {}
        const before = stored.screens[node]
        if (
          before == null &&
          keeps(entry.vncPassword) &&
          keeps(entry.macosPassword)
        )
          continue
        const vncPassword = keepSecret(
          entry.vncPassword,
          before?.vncPassword,
          secretValue('vncPassword'),
        )
        const macosPassword = keepSecret(
          entry.macosPassword,
          before?.macosPassword,
          secretValue('macosPassword'),
        )
        if (vncPassword == null || macosPassword == null)
          throw new Error(
            `The screen of ${node.slice(0, 40)} needs vncPassword and macosPassword`,
          )
        const user = entry.macosUser
        if (
          user != null &&
          (typeof user !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(user))
        )
          throw new Error('macosUser is a macOS account name')
        out.screens[node] = {
          vncPassword,
          macosPassword,
          ...(user == null || user === '' ? {} : { macosUser: user as string }),
        }
      }
      for (const [name, raw] of Object.entries(
        objectOf(value.shaping, 'shaping') ?? {},
      )) {
        if (!SECRET_NAME.test(name))
          throw new Error(
            `${name.slice(0, 70)} is not a secret name: A-Z, 0-9 and _, starting with a letter`,
          )
        const kept = keepSecret(
          raw,
          stored.shaping[name],
          secretValue(`shaping.${name}`),
        )
        if (kept != null) out.shaping[name] = kept
      }
      const ai = objectOf(value.ai, 'ai') ?? {}
      for (const field of Object.keys(ai))
        if (field !== 'jev' && field !== 'anthropic')
          throw new Error(`ai has no field ${field.slice(0, 40)}`)
      const jev = keepSecret(ai.jev, stored.ai.jev, secretValue('ai.jev'))
      const anthropic = keepSecret(
        ai.anthropic,
        stored.ai.anthropic,
        secretValue('ai.anthropic'),
      )
      if (jev != null) out.ai.jev = jev
      if (anthropic != null) out.ai.anthropic = anthropic
      refuseUsed(out, stored)
      return out as unknown as SettingValue
    },
    // A device may have named a secret while the write was validated.
    check: (value, current): void => {
      refuseUsed(storedTestSecrets(value), storedTestSecrets(current))
    },
    redact: (value): SettingValue => {
      const stored = storedTestSecrets(value)
      return {
        screens: Object.fromEntries(
          Object.entries(stored.screens).map(([node, entry]) => [
            node,
            {
              vncPassword: { set: true },
              macosPassword: { set: true },
              ...(entry.macosUser == null
                ? {}
                : { macosUser: entry.macosUser }),
            },
          ]),
        ),
        shaping: Object.fromEntries(
          Object.keys(stored.shaping).map((name) => [name, { set: true }]),
        ),
        ai: {
          ...(stored.ai.jev == null ? {} : { jev: { set: true } }),
          ...(stored.ai.anthropic == null ? {} : { anthropic: { set: true } }),
        },
      }
    },
    ...(options.changed == null ? {} : { changed: options.changed }),
  }
}
