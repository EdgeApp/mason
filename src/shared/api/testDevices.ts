import {
  asArray,
  asBoolean,
  asEither,
  asMaybe,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
  type Cleaner,
} from 'cleaners'
import type { SecretSet } from './settings.js'

/** The fingerprint the node device routes take for the master's own engine. */
export const MASTER_NODE = 'master'

/** `GET`, `PUT /api/v2/nodes/:fingerprint/devices`: a node's device configuration, master only. */
export const nodeDevicesPath = (fingerprint: string): string =>
  `/api/v2/nodes/${encodeURIComponent(fingerprint)}/devices`

/** `PUT`, `DELETE /api/v2/nodes/:fingerprint/devices/:id`: one shared device. */
export const nodeDevicePath = (fingerprint: string, id: string): string =>
  `${nodeDevicesPath(fingerprint)}/${encodeURIComponent(id)}`

/** `GET /api/v2/principals?sub=…`: who lease holders are, on the master and the host. */
export const PRINCIPALS_PATH = '/api/v2/principals'

/** `/api/v2/settings/testDevices`, the cluster's engine settings. */
export const TEST_DEVICES_SETTINGS_PATH = '/api/v2/settings/testDevices'
/** `/api/v2/settings/testSecrets`, the secrets nodes cache. */
export const TEST_SECRETS_SETTINGS_PATH = '/api/v2/settings/testSecrets'

/** `GET`, `PUT /api/v2/nodes/:fingerprint/browsers`: a node's browser counts and its probe. */
export const nodeBrowsersPath = (fingerprint: string): string =>
  `/api/v2/nodes/${encodeURIComponent(fingerprint)}/browsers`

/** `POST /api/v2/nodes/:fingerprint/browsers/check`: the node probes its browser again (Re-check). */
export const nodeBrowsersCheckPath = (fingerprint: string): string =>
  `${nodeBrowsersPath(fingerprint)}/check`

/** The browser capability sets, least capable first. */
export const BROWSER_SETS = ['generic', 'gpu', 'videoDecode', 'hevc'] as const

/** A browser capability set: the features each of its browsers has. */
export type BrowserSet = (typeof BROWSER_SETS)[number]

/** A capability a node's browser probe detects. */
export type BrowserFeature = 'gpu' | 'videoDecode' | 'hevc'

/** Each set's features, as the engine gives its browsers. */
export const BROWSER_SET_FEATURES: Record<BrowserSet, BrowserFeature[]> = {
  generic: [],
  gpu: ['gpu'],
  videoDecode: ['gpu', 'videoDecode'],
  hevc: ['gpu', 'videoDecode', 'hevc'],
}

/** Each set's name, as the page shows it. */
export const BROWSER_SET_LABELS: Record<BrowserSet, string> = {
  generic: 'Generic',
  gpu: 'GPU',
  videoDecode: 'GPU + video decode',
  hevc: 'GPU + video decode + HEVC',
}

/** Each feature's name in a sentence ("HEVC is no longer detected"). */
export const BROWSER_FEATURE_NAMES: Record<BrowserFeature, string> = {
  gpu: 'GPU',
  videoDecode: 'video decode',
  hevc: 'HEVC',
}

/** Each feature's name on a chip or a badge ("Video decode"). */
export const BROWSER_FEATURE_LABELS: Record<BrowserFeature, string> = {
  gpu: 'GPU',
  videoDecode: 'Video decode',
  hevc: 'HEVC',
}

/** The most browsers of one set a node offers. */
export const BROWSER_COUNT_MAX = 16

/** Each set's browser count, a whole number from 0 to 16; 0 is off. */
export type BrowserCounts = Record<BrowserSet, number>

/** `PUT /api/v2/nodes/:fingerprint/browsers`: sets' counts; a missing set keeps its stored count. */
export interface NodeBrowsersInput {
  sets: Partial<BrowserCounts>
}

/**
 * A node's last browser probe, as its engine reported it: `checking`
 * while a probe runs (beside the last result's capabilities), `ok`,
 * `noBrowser` (none installed, none downloaded) or `failed`.
 */
export interface BrowserProbe {
  state: 'ok' | 'noBrowser' | 'failed' | 'checking'
  /** `chrome` (the installed Chrome) or `chromium` (the download). */
  source?: string
  /** The browser's product and version, `Chrome/131.0.6778.86`. */
  browser?: string
  /** WebGL's renderer. */
  renderer?: string
  gpu: boolean
  videoDecode: boolean
  hevc: boolean
  /** When the probe ended, ISO 8601. */
  checkedAt?: string
  error?: string
}

/** A set the node no longer offers because its probe stopped detecting a feature; its count is kept. */
export interface WithdrawnBrowsers {
  set: BrowserSet
  count: number
  missing: BrowserFeature[]
}

/** `GET /api/v2/nodes/:fingerprint/browsers`. */
export interface NodeBrowsersView {
  node: NodeDevicesView['node']
  /** The browser pool that sets its counts, for a pool machine's node; its counts are then read-only. */
  pool?: string
  /** The node's last probe; null before its first report of one. */
  probe: BrowserProbe | null
  /** Each set's count, 0 to 16 (0 is off); a withdrawn set's is kept. */
  sets: BrowserCounts
  /** The sets the probe supports, least capable first. */
  supported: BrowserSet[]
  /** The sets with a count above 0 that the probe does not support. */
  withdrawn: WithdrawnBrowsers[]
  /** The browsers the node offers: the supported sets' counts. */
  total: number
  applied: NodeDevicesApplied | null
  pending: boolean
  notice?: string
}

/** The counts a push gives the engine's `browsers` block. */
export type PushedBrowsers = BrowserCounts

/** The computer device's local id: the node's own screen. */
export const COMPUTER_DEVICE = 'mac'

/**
 * A device shaped through a paired UDM conditioner, by its id: the node
 * turns it into calls to masond's loopback relay, which shapes the
 * device's Wi-Fi address on the gateway.
 */
export interface ConditionerShaping {
  conditioner: number
}

/** A shared device's traffic shaping: a paired conditioner. */
export type NodeShaping = ConditionerShaping

/**
 * Whether a device's shaping names a conditioner: one stored or pushed by an
 * earlier Mason may hold custom calls, which no longer shape anything.
 */
export const isConditionerShaping = (
  shaping: unknown,
): shaping is ConditionerShaping =>
  shaping != null &&
  typeof shaping === 'object' &&
  typeof (shaping as { conditioner?: unknown }).conditioner === 'number'

/** The capability a node reports in `testDevices.discovered` once it turns `{conditioner}` shaping into relay calls. */
export const CONDITIONER_SHAPING_FEATURE = 'conditionerShaping'

/** A shared device as a manager sends it: everything but its id is optional. */
export interface NodeDeviceInput {
  /** The engine's local id: serial, UDID, AVD, or `mac` for the node's own screen. */
  id: string
  /** Display name; absent keeps the discovered name. */
  name?: string
  description?: string
  /** The engine's per-device capabilities, a JSON object. */
  capabilities?: Record<string, unknown>
  shaping?: NodeShaping
  /** This device's longest lease, 60 s up to the cluster's maximum; absent: the cluster's. */
  leaseMaxSeconds?: number
  /** False: Mason never restarts this phone by itself; absent: it may. */
  autoRestart?: boolean
}

/** A shared device, as `GET …/devices` answers it. */
export interface NodeDevice extends NodeDeviceInput {
  description: string
  /** True when it was unshared while leased or reserved: it waits for the lease to end. */
  unshareAfterLease: boolean
  createdAt: number
  updatedAt: number
}

/** A device's lease, or one of its reservations, as the engine lists it (never a lease id). */
export interface DeviceHold {
  holder?: string
  label?: string
  startsAt?: string
  expiresAt?: string
}

/**
 * A shared phone's preparation on its node's engine: `preparing` (`step`
 * is `webdriveragent`, `address` or, while the phone restarts, `restart`),
 * `failed` (an iPhone whose WebDriverAgent did not work, or a phone that a
 * restart did not bring back; `reason` says why) or `ready` (leasable;
 * `reason` says why it has no address). `retryAt` (RFC 3339) is the next
 * attempt for a `failed` phone or a `ready` one without an address.
 * `since` (RFC 3339) is when it entered its state: for `preparing` and
 * `failed`, when it stopped being ready (a retry that fails again keeps
 * it); for `ready`, when it became ready.
 */
export interface DevicePrep {
  state: string
  step?: string
  reason?: string
  retryAt?: string
  since?: string
  /**
   * The healing under way: an iPhone's USB recovery after its preparation
   * failed on its destination, and its machine's CoreDevice reset; on every
   * other iPhone of the machine, the reset alone while the machine drains
   * for it or runs it.
   */
  recovery?: DeviceRecovery
  /** What only a person at the phone can do now. */
  needsHand?: NeedsHand
}

/** Why a phone needs a person (`passcode`, `unreachable`), in words, and since when (RFC 3339). */
export interface NeedsHand {
  reason: string
  message: string
  since?: string
}

/**
 * A phone's last restart, or the one that runs, which has no `outcome` yet.
 * `count` counts only those Mason made by itself since the phone last worked
 * for an hour; `nextAt` is the next one it may make; `seen` is what was seen
 * of this one, in order: `sent`, `left`, `returned`, `prepared`. Times are
 * RFC 3339.
 */
export interface PhoneRestart {
  count: number
  lastAt: string
  nextAt?: string
  by: 'mason' | 'person'
  why?: string
  outcome?: 'ok' | 'failed' | 'unsure'
  seen?: string[]
}

/** An iPhone's USB recovery, its machine's CoreDevice reset and a phone's restart (times RFC 3339). */
export interface DeviceRecovery {
  usbAttempts?: number
  lastUsbAttemptAt?: string
  nextUsbAttemptAt?: string
  coreDeviceReset?: CoreDeviceReset
  restart?: PhoneRestart
}

/**
 * A machine's restart of CoreDeviceService: `wanted` (it waits for the
 * machine's Apple devices to be idle), `draining` (new leases of them are
 * refused until it runs, or until `drainEndsAt`) or `resetting`, for the
 * Apple devices in `devices`; `blockedBy` are the Apple devices in use that
 * kept it from running at the last check; `wedge`, while the machine's
 * CoreDevice looks wedged, the Apple devices that failed on their
 * destination together.
 */
export interface CoreDeviceReset {
  state: string
  devices: string[]
  wantedSince?: string
  dueAt?: string
  drainAt?: string
  drainEndsAt?: string
  blockedBy?: string[]
  wedge?: string[]
  lastResetAt?: string
  lastResetError?: string
}

/** A phone's own Wi-Fi IPv4 address (and, on Android, its MAC there), read at `readAt` from `source`. */
export interface DeviceAddress {
  ipv4?: string
  mac?: string
  /** `wda`, `adb` or `mock`. */
  source: string
  /** RFC 3339. */
  readAt: string
}

/** A device a node's engine found, from its last report. */
export interface DiscoveredDevice {
  /** The engine's local id. */
  id: string
  name?: string
  platform?: string
  kind?: string
  model?: string
  osVersion?: string
  state?: string
  lease?: DeviceHold
  reservations?: DeviceHold[]
  /** A shared phone's preparation; only Mason's engine reports it. */
  prep?: DevicePrep
  /** A prepared phone's own Wi-Fi address (not its host's). */
  address?: DeviceAddress
}

/** A discovered device beside the configuration: whether it is shared. */
export interface DiscoveredDeviceView extends DiscoveredDevice {
  shared: boolean
}

/**
 * WebDriverAgent's signing for a node that shares a physical iPhone or
 * iPad: the master's team, its profile's expiry, the node's builds (one
 * per shared iOS version) and where the build is.
 */
export interface WdaStatus {
  team?: string
  profileExpires?: number
  builds: Array<{ osVersion: string; digest: string }>
  /** `pending`: no build was started since the master started (the node is offline, or not pushed yet). */
  state: 'ready' | 'building' | 'failed' | 'needsTeam' | 'pending'
  error?: string
}

/**
 * A host Mac's camera permission for its iPhone screen-capture helper, as
 * its engine answers `GET /v1/host/capture-permission`: reported by a node
 * whose devices include a physical iPhone or iPad.
 */
export interface CapturePermissionView {
  state:
    | 'authorized'
    | 'not-determined'
    | 'waiting'
    | 'denied'
    | 'restricted'
    | 'unsupported'
    | 'unknown'
  /** The app name macOS's prompt shows. */
  app: string
  /** Whether the engine can accept the prompt itself: `ready`, or why not. */
  screenSharing: string
  checkedAt?: string
  promptedAt?: string
  /** Whether an accept over Screen Sharing runs for the prompt now. */
  accepting?: boolean
  /** The latest attempt to accept the prompt over Screen Sharing. */
  accept?: {
    by: string
    result: 'accepted' | 'failed'
    error?: string
    at: string
  }
  /** Why the engine's latest check got no answer, until one does. */
  checkError?: string
}

/** What a node answered for its last configuration. */
export interface NodeDevicesApplied {
  revision: number
  at: number
  error?: string
}

/** `GET /api/v2/nodes/:fingerprint/devices`. */
export interface NodeDevicesView {
  node: {
    fingerprint: string
    name: string
    meshName?: string
    role: 'master' | 'worker' | 'host'
    connected: boolean
    version?: string
  }
  shared: NodeDevice[]
  /** The node's last report; kept while it is away. */
  discovered: DiscoveredDeviceView[]
  engine: { adbPath?: string }
  applied: NodeDevicesApplied | null
  /** A change is waiting for the node: it is away, or has not answered yet. */
  pending: boolean
  /** Why the node cannot apply its configuration yet (an older Mason). */
  notice?: string
  /** Why a device is pushed without its shaping, by device id (`conditioner 7 is not paired`). */
  deviceNotices?: Record<string, string>
  wda?: WdaStatus
  /** The host Mac's iPhone screen-capture permission, from the node's last report. */
  capture?: CapturePermissionView
  /** The browsers it offers: the supported sets' counts, a withdrawn set's left out. */
  browsers: number
}

/** `PUT /api/v2/nodes/:fingerprint/devices`: the whole configuration. */
export interface NodeDevicesInput {
  devices: NodeDeviceInput[]
  engine?: { adbPath?: string }
}

/** The `testDevices` settings area: the engine settings every node gets. */
export interface TestDevicesSetting {
  leaseMaxMinutes: number
  reservationLeadHours: number
  appleTeam?: string
  wdaBundlePrefix?: string
  aiChecks: boolean
  aiMaxBudgetUsdPerCall?: number
  installAppHosts: string[]
}

/** The `testSecrets` settings area as a read shows it: no value, ever. */
export interface TestSecretsSetting {
  screens: Record<
    string,
    { vncPassword: SecretSet; macosPassword: SecretSet; macosUser?: string }
  >
  ai: { jev?: SecretSet; anthropic?: SecretSet }
}

/** `GET /api/v2/principals?sub=…`: each asked principal's name; one nothing names is its raw id. */
export type PrincipalNames = Record<string, string>

/** One device of a node's configuration as the master pushes it. */
export interface PushedDevice {
  id: string
  name?: string
  description?: string
  capabilities?: Record<string, unknown>
  shaping?: NodeShaping
  leaseMaxSeconds?: number
  /** Only ever false: Mason does not restart the phone by itself. */
  autoRestart?: boolean
  /** False while it waits for its lease to end: the engine stops offering it. */
  offered: boolean
}

/** The engine settings in a push. */
export interface PushedEngine {
  leaseMaxSeconds: number
  reservationLeadSeconds: number
  wda?: { teamId: string; bundleId?: string }
  installAppHosts: string[]
  aiMaxBudgetUsdPerCall?: number
}

/**
 * A conditioner a node's devices shape through: where it is, its pinned
 * certificate, and the node's own key for it (derived from the root key,
 * which never leaves the master), signed as `keyId`.
 */
export interface PushedConditioner {
  host: string
  port: number
  certHash: string
  /** The node's identity fingerprint. */
  keyId: string
  /** base64url of the derived node key. */
  key: string
}

/** The secrets a node uses, and only those. */
export interface PushedSecrets {
  screen?: { vncPassword: string; macosPassword: string; macosUser?: string }
  ai?: { jev?: string; anthropic?: string }
  /** The conditioners its devices use, by id. */
  conditioners?: Record<string, PushedConditioner>
}

/** `POST /api/v2/nodes/:fingerprint/wda/build`: build WebDriverAgent again ("Build again"). */
export const wdaBuildPath = (fingerprint: string): string =>
  `/api/v2/nodes/${encodeURIComponent(fingerprint)}/wda/build`

/**
 * `testDevices.wdaBuild` (master → a macOS node): the master's development
 * identity and the runner's profile, to build WebDriverAgent with. The
 * node answers at once; the build's end is the `testDevices.wdaBuilt` event.
 */
export interface WdaBuildRequest {
  buildId: string
  teamId: string
  /** `<prefix>.mason.wda`; the runner is `<bundleId>.xctrunner`. */
  bundleId: string
  /** The development certificate and its private key, PEM. */
  certificate: string
  privateKey: string
  sha1: string
  /** The `<bundleId>.xctrunner` development profile. */
  profile: { bundleId: string; name: string; uuid: string; content: string }
  profileDigest: string
}

/** `testDevices.wdaBuild`'s answer: the build started, or why not. */
export interface WdaBuildAnswer {
  buildId: string
  started: boolean
  error?: string
  /** Refused because this build runs: its end comes as `testDevices.wdaBuilt`. */
  running?: string
}

/** `testDevices.wdaBuilt` (node → master): a build ended, with its builds or its error. */
export interface WdaBuilt {
  buildId: string
  builds?: Array<{ osVersion: string; digest: string }>
  error?: string
  at: number
}

export const asWdaBuildRequest = asObject<WdaBuildRequest>({
  buildId: asString,
  teamId: asString,
  bundleId: asString,
  certificate: asString,
  privateKey: asString,
  sha1: asString,
  profile: asObject({
    bundleId: asString,
    name: asString,
    uuid: asString,
    content: asString,
  }),
  profileDigest: asString,
})

export const asWdaBuildAnswer = asObject<WdaBuildAnswer>({
  buildId: asString,
  started: asBoolean,
  error: asOptional(asString),
  running: asOptional(asString),
})

export const asWdaBuilt = asObject<WdaBuilt>({
  buildId: asString,
  builds: asOptional(
    asArray(asObject({ osVersion: asString, digest: asString })),
  ),
  error: asOptional(asString),
  at: asNumber,
})

/** `testDevices.config` (master → node): a node's whole configuration. */
export interface TestDevicesConfig {
  revision: number
  devices: PushedDevice[]
  engine: PushedEngine
  adbPath?: string
  secrets?: PushedSecrets
  /** The browsers the engine lists, per set; absent when every count is 0. */
  browsers?: PushedBrowsers
}

/** A device a node shared through its maestro-d hub before the upgrade. */
export interface SeedDevice {
  id: string
  description?: string
  capabilities?: Record<string, unknown>
  leaseMaxSeconds?: number
}

/** What a node's first boot of this release read of its maestro-d sharing. */
export interface TestDevicesSeed {
  /** `maestro-d`: a hub's arguments or configuration; `mason`: a node from before this release; `none`. */
  source: 'maestro-d' | 'mason' | 'none'
  /** Every own device but the computer is shared (a node from before this release). */
  shareLocal: boolean
  devices: SeedDevice[]
  installAppHosts: string[]
  /** What has no per-node home and is not applied. */
  skipped: string[]
}

/** `testDevices.seed`'s answer: the seed and the devices it shares, or none. */
export interface TestDevicesSeedAnswer {
  seed: TestDevicesSeed | null
  devices?: SeedDevice[]
}

const asRecordOf =
  <T>(clean: Cleaner<T>): Cleaner<Record<string, T>> =>
  (raw) => {
    if (raw == null || typeof raw !== 'object' || Array.isArray(raw))
      throw new TypeError('Expected an object')
    const out: Record<string, T> = {}
    for (const [key, value] of Object.entries(raw)) out[key] = clean(value)
    return out
  }

const asJsonObject: Cleaner<Record<string, unknown>> = (raw) => {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw))
    throw new TypeError('Expected a JSON object')
  return raw as Record<string, unknown>
}

export const asConditionerShaping = asObject<ConditionerShaping>({
  conditioner: asNumber,
})

export const asNodeShaping: Cleaner<NodeShaping> = asConditionerShaping

export const asPushedConditioner = asObject<PushedConditioner>({
  host: asString,
  port: asNumber,
  certHash: asString,
  keyId: asString,
  key: asString,
})

const asDeviceHold = asObject<DeviceHold>({
  holder: asOptional(asString),
  label: asOptional(asString),
  startsAt: asOptional(asString),
  expiresAt: asOptional(asString),
})

const asCoreDeviceReset = asObject<CoreDeviceReset>({
  state: asString,
  devices: asArray(asString),
  wantedSince: asOptional(asString),
  dueAt: asOptional(asString),
  drainAt: asOptional(asString),
  drainEndsAt: asOptional(asString),
  blockedBy: asOptional(asArray(asString)),
  wedge: asOptional(asArray(asString)),
  lastResetAt: asOptional(asString),
  lastResetError: asOptional(asString),
})

/** A malformed `restart` is dropped, never the `recovery` that carries it. */
const asPhoneRestart = asMaybe(
  asObject<PhoneRestart>({
    count: asNumber,
    lastAt: asString,
    nextAt: asOptional(asString),
    by: asValue('mason', 'person'),
    why: asOptional(asString),
    outcome: asOptional(asValue('ok', 'failed', 'unsure')),
    seen: asOptional(asArray(asString)),
  }),
)

/** A malformed `needsHand` is dropped, never the `prep` that carries it. */
const asNeedsHand = asMaybe(
  asObject<NeedsHand>({
    reason: asString,
    message: asString,
    since: asOptional(asString),
  }),
)

/** A malformed `recovery` is dropped, never the `prep` that carries it. */
const asDeviceRecovery = asMaybe(
  asObject<DeviceRecovery>({
    usbAttempts: asOptional(asNumber),
    lastUsbAttemptAt: asOptional(asString),
    nextUsbAttemptAt: asOptional(asString),
    coreDeviceReset: asOptional(asCoreDeviceReset),
    restart: asPhoneRestart,
  }),
)

/** A malformed `prep` or `address` is dropped, never the device that carries it. */
export const asDevicePrep = asMaybe(
  asObject<DevicePrep>({
    state: asString,
    step: asOptional(asString),
    reason: asOptional(asString),
    retryAt: asOptional(asString),
    since: asOptional(asString),
    recovery: asDeviceRecovery,
    needsHand: asNeedsHand,
  }),
)

export const asDeviceAddress = asMaybe(
  asObject<DeviceAddress>({
    ipv4: asOptional(asString),
    mac: asOptional(asString),
    source: asString,
    readAt: asString,
  }),
)

export const asDiscoveredDevice = asObject<DiscoveredDevice>({
  id: asString,
  name: asOptional(asString),
  platform: asOptional(asString),
  kind: asOptional(asString),
  model: asOptional(asString),
  osVersion: asOptional(asString),
  state: asOptional(asString),
  lease: asOptional(asDeviceHold),
  reservations: asOptional(asArray(asDeviceHold)),
  prep: asDevicePrep,
  address: asDeviceAddress,
})

export const asNodeDevice = asObject<NodeDevice>({
  id: asString,
  name: asOptional(asString),
  description: asString,
  capabilities: asOptional(asJsonObject),
  shaping: asOptional(asNodeShaping),
  leaseMaxSeconds: asOptional(asNumber),
  autoRestart: asOptional(asBoolean),
  unshareAfterLease: asBoolean,
  createdAt: asNumber,
  updatedAt: asNumber,
})

const asWdaStatus = asObject<WdaStatus>({
  team: asOptional(asString),
  profileExpires: asOptional(asNumber),
  builds: asArray(asObject({ osVersion: asString, digest: asString })),
  state: asValue('ready', 'building', 'failed', 'needsTeam', 'pending'),
  error: asOptional(asString),
})

export const asCapturePermissionView = asObject<CapturePermissionView>({
  state: asValue(
    'authorized',
    'not-determined',
    'waiting',
    'denied',
    'restricted',
    'unsupported',
    'unknown',
  ),
  app: asString,
  screenSharing: asString,
  checkedAt: asOptional(asString),
  promptedAt: asOptional(asString),
  accepting: asOptional(asBoolean),
  accept: asOptional(
    asObject({
      by: asString,
      result: asValue('accepted', 'failed'),
      error: asOptional(asString),
      at: asString,
    }),
  ),
  checkError: asOptional(asString),
})

const asNodeOfView = asObject<NodeDevicesView['node']>({
  fingerprint: asString,
  name: asString,
  meshName: asOptional(asString),
  role: asValue('master', 'worker', 'host'),
  connected: asBoolean,
  version: asOptional(asString),
})

const asApplied = asEither(
  asNull,
  asObject<NodeDevicesApplied>({
    revision: asNumber,
    at: asNumber,
    error: asOptional(asString),
  }),
)

export const asNodeDevicesView = asObject<NodeDevicesView>({
  node: asNodeOfView,
  shared: asArray(asNodeDevice),
  discovered: asArray(
    asObject<DiscoveredDeviceView>({
      ...asDiscoveredDevice.shape,
      shared: asBoolean,
    }),
  ),
  engine: asObject({ adbPath: asOptional(asString) }),
  applied: asApplied,
  pending: asBoolean,
  notice: asOptional(asString),
  deviceNotices: asOptional(asRecordOf(asString)),
  wda: asOptional(asWdaStatus),
  capture: asOptional(asCapturePermissionView),
  browsers: asNumber,
})

/** A probe as the engine answers it: the fields the master keeps, and nothing else (no binary path). */
export const asBrowserProbe = asObject<BrowserProbe>({
  state: asValue('ok', 'noBrowser', 'failed', 'checking'),
  source: asOptional(asString),
  browser: asOptional(asString),
  renderer: asOptional(asString),
  gpu: asOptional(asBoolean, false),
  videoDecode: asOptional(asBoolean, false),
  hevc: asOptional(asBoolean, false),
  checkedAt: asOptional(asString),
  error: asOptional(asString),
})

export const asBrowserSet = asValue(...BROWSER_SETS)
const asBrowserFeature = asValue('gpu', 'videoDecode', 'hevc')

/** Every set's count. */
export const asBrowserCounts = asObject<BrowserCounts>({
  generic: asNumber,
  gpu: asNumber,
  videoDecode: asNumber,
  hevc: asNumber,
})

export const asNodeBrowsersView = asObject<NodeBrowsersView>({
  node: asNodeOfView,
  pool: asOptional(asString),
  probe: asEither(asNull, asBrowserProbe),
  sets: asBrowserCounts,
  supported: asArray(asBrowserSet),
  withdrawn: asArray(
    asObject<WithdrawnBrowsers>({
      set: asBrowserSet,
      count: asNumber,
      missing: asArray(asBrowserFeature),
    }),
  ),
  total: asNumber,
  applied: asApplied,
  pending: asBoolean,
  notice: asOptional(asString),
})

export const asTestDevicesSetting = asObject<TestDevicesSetting>({
  leaseMaxMinutes: asNumber,
  reservationLeadHours: asNumber,
  appleTeam: asOptional(asString),
  wdaBundlePrefix: asOptional(asString),
  aiChecks: asBoolean,
  aiMaxBudgetUsdPerCall: asOptional(asNumber),
  installAppHosts: asArray(asString),
})

const asSecretSet = asObject<SecretSet>({ set: asBoolean })

export const asTestSecretsSetting = asObject<TestSecretsSetting>({
  screens: asOptional(
    asRecordOf(
      asObject({
        vncPassword: asSecretSet,
        macosPassword: asSecretSet,
        macosUser: asOptional(asString),
      }),
    ),
    () => ({}),
  ),
  ai: asOptional(
    asObject({
      jev: asOptional(asSecretSet),
      anthropic: asOptional(asSecretSet),
    }),
    () => ({}),
  ),
})

export const asPrincipalNames: Cleaner<PrincipalNames> = asRecordOf(asString)

/** `GET /api/v2/device-workers`: the workers a device ticket opens, for "Open node". */
export const DEVICE_WORKERS_PATH = '/api/v2/device-workers'

/** A connected worker that reported its web address: its mesh name names its devices (`<id>@<meshName>`). */
export interface DeviceWorker {
  meshName: string
  fingerprint: string
  name: string
}

export const asDeviceWorkers: Cleaner<DeviceWorker[]> = asArray(
  asObject<DeviceWorker>({
    meshName: asString,
    fingerprint: asString,
    name: asString,
  }),
)

/** The node's device engine, `/api/v2/test-devices/<path>` for the engine's `/v1/<path>`. */
export const TEST_DEVICES_API = '/api/v2/test-devices'

/** A device's lease or reservation as the engine lists it on a device (no lease id). */
export interface EngineHold {
  holder?: string
  label?: string
  description?: string
  startsAt?: string
  expiresAt: string
}

/** A device as `GET /api/v2/test-devices/devices` lists it: `<localId>@<node>`. */
export interface EngineDevice {
  id: string
  hub?: string
  localId?: string
  platform: string
  kind?: string
  /** The cloud provider that holds it; absent for a device of a node. */
  provider?: string
  name?: string
  model?: string
  osVersion?: string
  state?: string
  ready?: boolean
  machine?: string
  description?: string
  lease?: EngineHold
  reservations?: EngineHold[]
  available?: boolean
  maxSec?: number
  /** A shared phone's preparation on Mason's engine; leasable only once `ready`. */
  prep?: DevicePrep
  /** A prepared phone's own Wi-Fi address. */
  address?: DeviceAddress
  /** Whether a phone has a passcode, as Mason's engine last read it; absent for a device it does not prepare. */
  passcode?: 'set' | 'none' | 'unknown'
  /** Why a phone is listed and not ready: it does not trust the computer, or does not answer. */
  fault?: 'untrusted' | 'unreachable' | 'other'
  /** A browser's capabilities: `gpu`, `videoDecode`, `hevc`. */
  features?: string[]
}

/** A lease as `GET`/`POST /api/v2/test-devices/leases` answers it: its id is `X-Maestro-Lease`. */
export interface EngineLease {
  id: string
  device: string
  holder?: string
  label?: string
  description?: string
  startsAt?: string
  expiresAt: string
  state?: string
  ttlSec?: number
  maxSec?: number
}

const asEngineHold = asObject<EngineHold>({
  holder: asOptional(asString),
  label: asOptional(asString),
  description: asOptional(asString),
  startsAt: asOptional(asString),
  expiresAt: asString,
})

export const asEngineDevice = asObject<EngineDevice>({
  id: asString,
  hub: asOptional(asString),
  localId: asOptional(asString),
  platform: asOptional(asString, ''),
  kind: asOptional(asString),
  provider: asOptional(asString),
  name: asOptional(asString),
  model: asOptional(asString),
  osVersion: asOptional(asString),
  state: asOptional(asString),
  ready: asOptional(asBoolean),
  machine: asOptional(asString),
  description: asOptional(asString),
  lease: asOptional(asEngineHold),
  reservations: asOptional(asArray(asEngineHold)),
  available: asOptional(asBoolean),
  maxSec: asOptional(asNumber),
  prep: asDevicePrep,
  address: asDeviceAddress,
  // A value of a later engine is dropped, not the device.
  passcode: asMaybe(asValue('set', 'none', 'unknown')),
  fault: asMaybe(asValue('untrusted', 'unreachable', 'other')),
  features: asOptional(asArray(asString)),
})

export const asEngineLease = asObject<EngineLease>({
  id: asString,
  device: asString,
  holder: asOptional(asString),
  label: asOptional(asString),
  description: asOptional(asString),
  startsAt: asOptional(asString),
  expiresAt: asString,
  state: asOptional(asString),
  ttlSec: asOptional(asNumber),
  maxSec: asOptional(asNumber),
})

/** `GET /api/v2/test-devices/devices`. */
export const asEngineDevices = asObject({
  devices: asOptional(asArray(asEngineDevice), () => []),
})

/** `GET /api/v2/test-devices/leases`. */
export const asEngineLeases = asObject({
  leases: asOptional(asArray(asEngineLease), () => []),
})

/**
 * `POST /api/v2/test-devices/devices/:id/prepare`: the device as it starts to
 * prepare, or with no `prep` when only its failed attach was forgotten.
 */
export const asDevicePrepareAnswer = asObject({ device: asEngineDevice })

/** `POST /api/v2/test-devices/devices/:id/restart`: the phone as its restart begins. */
export const asDeviceRestartAnswer = asObject({ device: asEngineDevice })

/** `POST /api/v2/test-devices/leases`. */
export const asEngineLeaseAnswer = asObject({ lease: asEngineLease })

/** `GET /api/v2/test-devices/leases/waits/:requestId`: a browser lease waiting for a free browser. */
export const leaseWaitPath = (requestId: string): string =>
  `${TEST_DEVICES_API}/leases/waits/${encodeURIComponent(requestId)}`

/** A browser lease the master holds until a browser of its set is free, as the waits route answers it. */
export interface LeaseWait {
  /** The least capable set whose features cover the request's. */
  set: BrowserSet
  /** What it waits on now: `Starting 1 <pool> machine`, `Waiting for a <pool> machine to start`, … */
  reason: string
  /** The browser pool it waits on, when one serves it. */
  pool?: string
  /** Seconds it has waited. */
  waitedSec: number
  /** When it gives up, ISO 8601. */
  deadline: string
}

export const asLeaseWait = asObject<LeaseWait>({
  set: asBrowserSet,
  reason: asString,
  pool: asOptional(asString),
  waitedSec: asNumber,
  deadline: asString,
})

/** `GET /api/v2/test-devices/leases/waits/:requestId`'s answer. */
export const asLeaseWaitAnswer = asObject({ wait: asLeaseWait })

/** `GET /api/v2/worker/runs` on a worker's own listener, with `runs.read`. */
export const WORKER_RUNS_PATH = '/api/v2/worker/runs'

/** `GET /api/v2/worker/master` on a worker's own listener, with `testDevices.read`. */
export const WORKER_MASTER_PATH = '/api/v2/worker/master'

/** A stage a worker ran for a run: `result` and `finished` once it was reported. */
export interface WorkerRun {
  /** `<job>/<stage>/<attempt>`. */
  key: string
  project: string
  branch: string
  runId: string
  stage: string
  /** Milliseconds since the epoch. */
  started: number
  result?: string
  finished?: number
}

/** `GET /api/v2/worker/runs`: the stages running now, and the newest 20 reported, newest first. */
export interface WorkerRuns {
  current: WorkerRun[]
  recent: WorkerRun[]
}

/** `GET /api/v2/worker/master`: the master this worker is paired with, as its replica knows it. */
export interface WorkerMaster {
  /** The master's web origin's host name; absent until the master sets its origin. */
  name?: string
  /** The master's web origin (the `master` setting's, else the `host` setting's). */
  address?: string
  /** Whether the link to the master is up. */
  connected: boolean
  /** When the worker last knew its link was up, in milliseconds since the epoch. */
  lastSeen?: number
  state: 'ok' | 'waitingForMaster' | 'offlineGraceOver'
}

export const asWorkerRun = asObject<WorkerRun>({
  key: asString,
  project: asString,
  branch: asString,
  runId: asString,
  stage: asString,
  started: asNumber,
  result: asOptional(asString),
  finished: asOptional(asNumber),
})

export const asWorkerRuns = asObject<WorkerRuns>({
  current: asArray(asWorkerRun),
  recent: asArray(asWorkerRun),
})

export const asWorkerMaster = asObject<WorkerMaster>({
  name: asOptional(asString),
  address: asOptional(asString),
  connected: asBoolean,
  lastSeen: asOptional(asNumber),
  state: asValue('ok', 'waitingForMaster', 'offlineGraceOver'),
})
