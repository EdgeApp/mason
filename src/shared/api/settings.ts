// The Settings page's reads and answers (docs/api.md §3 API keys, §10
// Storage, §12 Settings, §13 Apple): paths, types and cleaners. Secret
// fields are write-only: a read shows them as `{ set: true }`, and a write
// sends `{ keep: true }` to keep the stored value.
import {
  asArray,
  asBoolean,
  asEither,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
  type Cleaner,
} from 'cleaners'
import { asPermissionName, asRoleName } from './session.js'
import type { Permission, PermissionArea, Role } from '../permissions.js'
import { asRecord } from './runs.js'

/** `GET|POST /api/v2/keys`: the keys, and a new one. */
export const KEYS_PATH = '/api/v2/keys'
/** `GET /api/v2/keys/permissions`: what each role's key may be given, and the form's areas. */
export const KEY_PERMISSIONS_PATH = '/api/v2/keys/permissions'
/** `DELETE /api/v2/keys/:id`: revokes a key. */
export const keyPath = (id: string): string =>
  `${KEYS_PATH}/${encodeURIComponent(id)}`

/** `POST /api/v2/apple/session`: signs the Apple ID in. */
export const APPLE_SESSION_PATH = '/api/v2/apple/session'
/** `POST /api/v2/apple/session/code`: sends Apple's two-factor code. */
export const APPLE_SESSION_CODE_PATH = '/api/v2/apple/session/code'
/** `POST /api/v2/apple/session/resend`: asks Apple for a new two-factor code. */
export const APPLE_SESSION_RESEND_PATH = '/api/v2/apple/session/resend'
/** `POST /api/v2/apple/setup`: checks a team's signing again. */
export const APPLE_SETUP_PATH = '/api/v2/apple/setup'
/** `POST /api/v2/apple/teams/:team/connection`: connects a team to the master, or disconnects it. */
export const appleTeamConnectionPath = (team: string): string =>
  `/api/v2/apple/teams/${encodeURIComponent(team)}/connection`

/** `POST /api/v2/apple/teams/:team/own-key`: gives a team a key of this master's own. */
export const appleTeamOwnKeyPath = (team: string): string =>
  `/api/v2/apple/teams/${encodeURIComponent(team)}/own-key`

/** The settings areas the page reads. */
export type SettingsArea =
  | 'github'
  | 'host'
  | 'master'
  | 'signIn'
  | 'nodeTypes'
  | 'cloud'
  | 'cluster'
  | 'logShipping'
/** `GET|PUT /api/v2/settings/:area`. */
export const settingsPath = (area: SettingsArea): string =>
  `/api/v2/settings/${area}`
/** `PUT|DELETE /api/v2/settings/signIn/methods/:id`. */
export const signInMethodPath = (id: string): string =>
  `/api/v2/settings/signIn/methods/${encodeURIComponent(id)}`
/** `PUT|DELETE /api/v2/settings/nodeTypes/:type`. */
export const nodeTypePath = (type: string): string =>
  `/api/v2/settings/nodeTypes/${encodeURIComponent(type)}`
/** `PUT /api/v2/settings/cloud/budget`: the one monthly cloud budget (pools, test machines, test storage). */
export const CLOUD_BUDGET_SETTING_PATH = '/api/v2/settings/cloud/budget'
/** `GET|PUT /api/v2/settings/cloud/deviceFarm`: Device Farm's account and limits. */
export const DEVICE_FARM_SETTING_PATH = '/api/v2/settings/cloud/deviceFarm'

/** `GET /api/v2/storage`: the storage setting and every location. */
export const STORAGE_PATH = '/api/v2/storage'
/** `POST /api/v2/storage/space`: adds an existing Space. */
export const STORAGE_SPACE_PATH = '/api/v2/storage/space'
/** `POST /api/v2/storage/space/new`: makes a new Space. */
export const STORAGE_NEW_SPACE_PATH = '/api/v2/storage/space/new'
/** `POST /api/v2/storage/disk`: new builds go to the host's disk. */
export const STORAGE_DISK_PATH = '/api/v2/storage/disk'
/** `POST /api/v2/storage/locations/:id/use`: new builds go there. */
export const storageUsePath = (id: string): string =>
  `/api/v2/storage/locations/${encodeURIComponent(id)}/use`
/** `DELETE /api/v2/storage/locations/:id`: removes a Space and its builds. */
export const storageLocationPath = (id: string): string =>
  `/api/v2/storage/locations/${encodeURIComponent(id)}`

/** The DigitalOcean regions that have Spaces, with their names. */
export const SPACES_REGION_CHOICES: ReadonlyArray<{
  value: string
  label: string
}> = [
  { value: 'sfo3', label: 'San Francisco (sfo3)' },
  { value: 'nyc3', label: 'New York (nyc3)' },
  { value: 'ams3', label: 'Amsterdam (ams3)' },
  { value: 'fra1', label: 'Frankfurt (fra1)' },
  { value: 'lon1', label: 'London (lon1)' },
  { value: 'sgp1', label: 'Singapore (sgp1)' },
  { value: 'syd1', label: 'Sydney (syd1)' },
  { value: 'blr1', label: 'Bangalore (blr1)' },
  { value: 'tor1', label: 'Toronto (tor1)' },
  { value: 'atl1', label: 'Atlanta (atl1)' },
]

/** A write-only field as a read shows it. */
export interface SecretSet {
  set: boolean
}

/** An API key as `GET /api/v2/keys` lists it; `token` only in the creation's answer. */
export interface ApiKey {
  id: string
  name: string
  role: Role
  projects: string[]
  branches: string[]
  createdAt: number
  expiresAt?: number
  revoked: boolean
  /** `builder` for an imported builder key, whose token has no id in it. */
  format: 'v1' | 'builder'
  /** The key's permission list, when it has one: it narrows the role. */
  permissions?: Permission[]
  token?: string
}

/**
 * What `GET /api/v2/keys/permissions` answers: each role's permissions, cut
 * to the caller's own, and the key form's groups of them.
 */
export interface KeyPermissions {
  roles: Record<Role, Permission[]>
  areas: PermissionArea[]
}

/** The Apple ID session, as the session routes answer it. */
export interface AppleSession {
  appleId?: string
  state: 'signedOut' | 'needsCode' | 'signedIn' | 'expired' | 'failed'
  notice?: string
  error?: string
}

/** What `POST /api/v2/apple/setup` answers. */
export interface AppleSetupResult {
  team: { id: string; name: string }
  key: string
  certificate: string
}

/** The `github` area: how Mason reaches GitHub, its secrets only as set. */
export interface GithubSetting {
  kind?: 'token' | 'app' | 'ssh'
  appId?: number
  installationId?: number
  /** The deploy key's public half. */
  publicKey?: string
}

/** The `host` area. */
export interface HostSetting {
  origin?: string
  workerOrigin?: string
}

/** The `cluster` area: how long nodes act on their copies without the master. */
export interface ClusterSetting {
  offlineGraceHours: number
  /** How long an SSH certificate for a test machine lasts, 24–720 hours; 24 when none is stored. */
  sshCertHours?: number
}

/** The `master` area: the master's own public origin. */
export interface MasterSetting {
  origin?: string
}

/** A sign-in method, every field but its client secret. */
export interface SignInMethod {
  id: string
  type: 'oidc' | 'oauth2'
  name: string
  issuer: string
  clientId: string
  enabled: boolean
  admitTesters: boolean
  authentication?: 'post' | 'basic'
  signingAlgorithm?: string
  authorizationEndpoint?: string
  tokenEndpoint?: string
  userinfoEndpoint?: string
  scopes?: string[]
  claims?: {
    subject?: string
    name?: string
    email?: string
    emailVerified?: string
  }
}

/** The `signIn` area. */
export interface SignInSetting {
  methods: SignInMethod[]
}

/** A node type: the software and settings every node of it keeps. */
export interface NodeType {
  software: {
    xcode: string[]
    xcodeDefault?: string
    allowBeta: boolean
    simulators: string[]
    commandLineTools: boolean
    rosetta: boolean
    brew: { formulae: string[]; casks: string[] }
    apt: string[]
    dnf: string[]
    docker: boolean
    node?: string
    java?: string
    rust?: string
    python?: string
    go?: string
    ruby?: string
    android: string[]
  }
  settings: {
    noSleep: boolean
    devToolsSecurity: boolean
    automationMode: boolean
  }
  diskThresholdGb: number
  androidLicensesAccepted?: { by: string; at: number }
}

/** The `cloud` area, as the budget card reads it. */
export interface CloudSetting {
  monthlyBudget?: number
  /** Device Farm's account; null or absent: off. */
  deviceFarm?: { account: string | null }
}

/** One `aws` account's Device Farm limits. */
export interface DeviceFarmLimits {
  /** Cloud devices held at once, 0–20; 0 keeps the account and launches nothing. */
  maxDevices: number
  /** A lease's default and longest idle release, 1–150 minutes. */
  idleReleaseMinutes: number
  /** The longest session, 5–150 minutes (Device Farm's own limit is 150). */
  sessionMinutes: number
  /** Dollars a device minute, 0–10 (metered remote access is 0.17). */
  pricePerMinute: number
  /** Dollars of Device Farm a month on this account, 0–100000; null: no own cap. */
  monthlyBudget: number | null
}

/** A Device Farm limit's bounds: from `min` to `max`, whole or not. */
export interface DeviceFarmBound {
  min: number
  max: number
  whole: boolean
}

/**
 * Each limit's bounds, which the master checks and the Settings card
 * offers; `monthlyBudget` may also be null. The engine checks its push
 * against the same numbers (`engine/pkg/masonengine/devicefarm.go`, with
 * `idleReleaseMinutes` in seconds), which `api.test.ts` compares.
 */
export const DEVICE_FARM_BOUNDS: Readonly<
  Record<keyof DeviceFarmLimits, Readonly<DeviceFarmBound>>
> = Object.freeze({
  maxDevices: { min: 0, max: 20, whole: true },
  idleReleaseMinutes: { min: 1, max: 150, whole: true },
  sessionMinutes: { min: 5, max: 150, whole: true },
  pricePerMinute: { min: 0, max: 10, whole: false },
  monthlyBudget: { min: 0, max: 100_000, whole: false },
})

/** `cloud.deviceFarm`: the `aws` account that serves Device Farm, and each account's limits. */
export interface DeviceFarmSetting {
  /** The `aws` account that serves Device Farm; null: Device Farm is off. */
  account: string | null
  /** By `aws` account id; an account with no entry uses the defaults. */
  limits: Record<string, DeviceFarmLimits>
}

/** `PUT /api/v2/settings/cloud/deviceFarm`'s body. */
export interface DeviceFarmChange {
  /** Absent: unchanged. */
  account?: string | null
  /** By account id: the fields given replace those of its entry (or of the defaults); null removes the entry. */
  limits?: Record<string, Partial<DeviceFarmLimits> | null>
}

/** This month's Device Farm use: dollars, minutes, sessions and those running. */
export interface DeviceFarmMonthView {
  dollars: number
  minutes: number
  sessions: number
  running: number
}

/** The master's engine as Device Farm sees it, or why it could not be read. */
export type DeviceFarmEngineView =
  | {
      configured: boolean
      /** The key id's last four characters, after "…". */
      accessKeyId?: string
      project?: string
      maxDevices?: number
      held: number
      budget: { open: boolean; reason?: string }
    }
  | { error: string }

/** `GET /api/v2/settings/cloud/deviceFarm`'s answer. */
export interface DeviceFarmView {
  setting: DeviceFarmSetting
  /** Every `aws` account, in the accounts' order. */
  accounts: Array<{
    id: string
    name: string
    /** The one `setting.account` names. */
    active: boolean
    /** Its entry, or the defaults. */
    limits: DeviceFarmLimits
    /** True when it has no entry. */
    defaults: boolean
    month: DeviceFarmMonthView
  }>
  engine: DeviceFarmEngineView
  /** This month's Device Farm spend, all accounts. */
  month: DeviceFarmMonthView
}

/** One place builds are stored. */
export interface StorageLocation {
  id: string
  kind: 'disk' | 'space'
  /** Whether new builds go here. */
  active: boolean
  bucket?: string
  region?: string
  endpoint?: string
  /** made: Mason made it; added: an administrator gave its key; host: made for a cloud host. */
  origin?: 'made' | 'added' | 'host'
  /** Whether Mason made the bucket, so removing it deletes it. */
  bucketOwned?: boolean
  account?: string
  host?: string
  addedAt?: number
  addedBy?: string
  /** Files and bytes the host holds there, when it answered. */
  usage?: { files: number; bytes: number }
}

/** What `GET /api/v2/storage` answers. */
export interface StorageView {
  driver?: 'disk' | 's3'
  locations: StorageLocation[]
}

/** What removing a location answers. */
export interface StorageRemoved {
  files: number
  bucketDeleted: boolean
}

const asStrings = asArray(asString)
const asPermissions = asArray(asPermissionName)

export const asApiKey = asObject<ApiKey>({
  id: asString,
  name: asString,
  role: asRoleName,
  projects: asOptional(asStrings, []),
  branches: asOptional(asStrings, []),
  createdAt: asNumber,
  expiresAt: asOptional(asNumber),
  revoked: asBoolean,
  format: asOptional(asValue('v1', 'builder'), 'v1'),
  permissions: asOptional(asPermissions),
  token: asOptional(asString),
})
export const asApiKeys = asArray(asApiKey)

export const asKeyPermissions = asObject<KeyPermissions>({
  roles: asObject({
    tester: asPermissions,
    developer: asPermissions,
    manager: asPermissions,
    admin: asPermissions,
  }),
  areas: asArray(
    asObject({ area: asString, label: asString, names: asStrings }),
  ),
})

export const asClusterSetting = asObject<ClusterSetting>({
  offlineGraceHours: asOptional(asNumber, 72),
  sshCertHours: asOptional(asNumber),
})

export const asAppleSession = asObject<AppleSession>({
  appleId: asOptional(asString),
  state: asValue('signedOut', 'needsCode', 'signedIn', 'expired', 'failed'),
  notice: asOptional(asString),
  error: asOptional(asString),
})

export const asAppleSetupResult = asObject<AppleSetupResult>({
  team: asObject({ id: asString, name: asString }),
  key: asString,
  certificate: asString,
})

/** What `POST /api/v2/apple/teams/:team/own-key` answers: the team and its new key. */
export interface AppleTeamOwnKey {
  team: { id: string; name: string }
  keyId: string
}

export const asAppleTeamOwnKey = asObject<AppleTeamOwnKey>({
  team: asObject({ id: asString, name: asString }),
  keyId: asString,
})

/** What `POST /api/v2/apple/teams/:team/connection` answers. */
export interface AppleTeamConnection {
  team: string
  connected: boolean
}

export const asAppleTeamConnection = asObject<AppleTeamConnection>({
  team: asString,
  connected: asBoolean,
})

export const asGithubSetting = asObject<GithubSetting>({
  kind: asOptional(asValue('token', 'app', 'ssh')),
  appId: asOptional(asNumber),
  installationId: asOptional(asNumber),
  publicKey: asOptional(asString),
})

export const asHostSetting = asObject<HostSetting>({
  origin: asOptional(asString),
  workerOrigin: asOptional(asString),
})

export const asMasterSetting = asObject<MasterSetting>({
  origin: asOptional(asString),
})

export const asSignInMethod = asObject<SignInMethod>({
  id: asString,
  type: asValue('oidc', 'oauth2'),
  name: asString,
  issuer: asString,
  clientId: asString,
  enabled: asOptional(asBoolean, true),
  admitTesters: asOptional(asBoolean, false),
  authentication: asOptional(asValue('post', 'basic')),
  signingAlgorithm: asOptional(asString),
  authorizationEndpoint: asOptional(asString),
  tokenEndpoint: asOptional(asString),
  userinfoEndpoint: asOptional(asString),
  scopes: asOptional(asStrings),
  claims: asOptional(
    asObject({
      subject: asOptional(asString),
      name: asOptional(asString),
      email: asOptional(asString),
      emailVerified: asOptional(asString),
    }),
  ),
})

export const asSignInSetting = asObject<SignInSetting>({
  methods: asOptional(asArray(asSignInMethod), []),
})

export const asNodeType = asObject<NodeType>({
  software: asObject({
    xcode: asOptional(asStrings, []),
    xcodeDefault: asOptional(asString),
    allowBeta: asOptional(asBoolean, false),
    simulators: asOptional(asStrings, []),
    commandLineTools: asOptional(asBoolean, false),
    rosetta: asOptional(asBoolean, false),
    brew: asOptional(
      asObject({
        formulae: asOptional(asStrings, []),
        casks: asOptional(asStrings, []),
      }),
      { formulae: [], casks: [] },
    ),
    apt: asOptional(asStrings, []),
    dnf: asOptional(asStrings, []),
    docker: asOptional(asBoolean, false),
    node: asOptional(asString),
    java: asOptional(asString),
    rust: asOptional(asString),
    python: asOptional(asString),
    go: asOptional(asString),
    ruby: asOptional(asString),
    android: asOptional(asStrings, []),
  }),
  settings: asOptional(
    asObject({
      noSleep: asOptional(asBoolean, false),
      devToolsSecurity: asOptional(asBoolean, false),
      automationMode: asOptional(asBoolean, false),
    }),
    { noSleep: false, devToolsSecurity: false, automationMode: false },
  ),
  diskThresholdGb: asOptional(asNumber, 40),
  androidLicensesAccepted: asOptional(asObject({ by: asString, at: asNumber })),
})
export const asNodeTypeSettings: Cleaner<Record<string, NodeType>> =
  asRecord(asNodeType)

export const asCloudSetting = asObject<CloudSetting>({
  monthlyBudget: asOptional(asNumber),
  deviceFarm: asOptional(
    asObject({ account: asOptional(asEither(asString, asNull), null) }),
  ),
})

export const asDeviceFarmLimits = asObject<DeviceFarmLimits>({
  maxDevices: asNumber,
  idleReleaseMinutes: asNumber,
  sessionMinutes: asNumber,
  pricePerMinute: asNumber,
  monthlyBudget: asEither(asNumber, asNull),
})

const asDeviceFarmMonthView = asObject<DeviceFarmMonthView>({
  dollars: asNumber,
  minutes: asNumber,
  sessions: asNumber,
  running: asNumber,
})

export const asDeviceFarmView = asObject<DeviceFarmView>({
  setting: asObject({
    account: asEither(asString, asNull),
    limits: asRecord(asDeviceFarmLimits),
  }),
  accounts: asArray(
    asObject({
      id: asString,
      name: asString,
      active: asBoolean,
      limits: asDeviceFarmLimits,
      defaults: asBoolean,
      month: asDeviceFarmMonthView,
    }),
  ),
  engine: asEither(
    asObject({ error: asString }),
    asObject({
      configured: asBoolean,
      accessKeyId: asOptional(asString),
      project: asOptional(asString),
      maxDevices: asOptional(asNumber),
      held: asNumber,
      budget: asObject({ open: asBoolean, reason: asOptional(asString) }),
    }),
  ),
  month: asDeviceFarmMonthView,
})

export const asStorageLocation = asObject<StorageLocation>({
  id: asString,
  kind: asValue('disk', 'space'),
  active: asBoolean,
  bucket: asOptional(asString),
  region: asOptional(asString),
  endpoint: asOptional(asString),
  origin: asOptional(asValue('made', 'added', 'host')),
  bucketOwned: asOptional(asBoolean),
  account: asOptional(asString),
  host: asOptional(asString),
  addedAt: asOptional(asNumber),
  addedBy: asOptional(asString),
  usage: asOptional(asObject({ files: asNumber, bytes: asNumber })),
})

export const asStorageView = asObject<StorageView>({
  driver: asOptional(asValue('disk', 's3')),
  locations: asOptional(asArray(asStorageLocation), []),
})

export const asStorageRemoved = asObject<StorageRemoved>({
  files: asNumber,
  bucketDeleted: asBoolean,
})
