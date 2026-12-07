import {
  asArray,
  asBoolean,
  asEither,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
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
/** `GET /api/v2/settings/testDevices/context`: what Settings → Test devices offers (master only). */
export const TEST_DEVICES_CONTEXT_PATH = '/api/v2/settings/testDevices/context'
/** `/api/v2/settings/testSecrets`, the secrets nodes cache. */
export const TEST_SECRETS_SETTINGS_PATH = '/api/v2/settings/testSecrets'

/** The computer device's local id: the node's own screen. */
export const COMPUTER_DEVICE = 'mac'

/** One HTTP call of a device's traffic shaping, as the engine's `config.json` holds it. */
export interface ShapingCall {
  method: string
  url: string
  headers?: Record<string, string>
  body?: unknown
  directionValues?: Record<string, string>
  insecureSkipVerify?: boolean
}

/** A device's two traffic-shaping calls, which go together. */
export interface DeviceShaping {
  setTrafficShape: ShapingCall
  resetTrafficShape: ShapingCall
}

/** A shared device as a manager sends it: everything but its id is optional. */
export interface NodeDeviceInput {
  /** The engine's local id: serial, UDID, AVD, or `mac` for the node's own screen. */
  id: string
  /** Display name; absent keeps the discovered name. */
  name?: string
  description?: string
  /** The engine's per-device capabilities, a JSON object. */
  capabilities?: Record<string, unknown>
  shaping?: DeviceShaping
  /** This device's longest lease, 60 s up to the cluster's maximum; absent: the cluster's. */
  leaseMaxSeconds?: number
}

/** What a shared device was last seen as in its node's reports, and when (ms). */
export interface DeviceLastSeen {
  name?: string
  platform?: string
  kind?: string
  model?: string
  osVersion?: string
  at: number
}

/** A shared device, as `GET …/devices` answers it. */
export interface NodeDevice extends NodeDeviceInput {
  description: string
  /** True when it was unshared while leased or reserved: it waits for the lease to end. */
  unshareAfterLease: boolean
  /** What its node last reported it as; absent for a device never seen since it was shared. */
  lastSeen?: DeviceLastSeen
  /** A shaping call carries a credential as written: move it to Test secrets. */
  literalCredential?: boolean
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
  /** Whether a run could use it now, as the engine lists it. */
  ready?: boolean
  /** What to do about a phone that is connected but not ready (`Allow USB debugging on the phone (tap Always allow)`). */
  statusMessage?: string
  lease?: DeviceHold
  reservations?: DeviceHold[]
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
  /** The Xcode the last build used (`Xcode 27.1`), from its end. */
  xcode?: string
}

/** Where a node's adb came from: the adb path setting, Mason's own Android SDK, `ANDROID_HOME`/`ANDROID_SDK_ROOT`, masond's own `PATH`, the login shell's `PATH`, or nowhere. */
export type AdbSource =
  | 'setting'
  | 'mason'
  | 'androidHome'
  | 'masond-path'
  | 'path'
  | 'none'

/** The adb a node gives its engine, as its discovery report says. */
export interface AdbStatus {
  path?: string
  source: AdbSource
  /** With no adb: `No adb on this node: …` and what to do; with a setting that names no executable file, that. */
  error?: string
  /** The adb server on the node's adb port, when it is another adb's. */
  foreignServer?: { pid: number; path: string }
}

/** How each source is named beside the adb it found: `Using <path> (<name>)`. */
export const ADB_SOURCE_NAMES: Record<Exclude<AdbSource, 'none'>, string> = {
  setting: 'this setting',
  mason: "Mason's Android SDK",
  androidHome: 'ANDROID_HOME',
  'masond-path': "masond's PATH",
  path: "the login shell's PATH",
}

export const asAdbStatus = asObject<AdbStatus>({
  path: asOptional(asString),
  source: asValue(
    'setting',
    'mason',
    'androidHome',
    'masond-path',
    'path',
    'none',
  ),
  error: asOptional(asString),
  foreignServer: asOptional(asObject({ pid: asNumber, path: asString })),
})

/** `POST /api/v2/nodes/:fingerprint/adb/restart`: restart the node's adb server with its own adb. */
export const adbRestartPath = (fingerprint: string): string =>
  `/api/v2/nodes/${encodeURIComponent(fingerprint)}/adb/restart`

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
  /** The adb path setting, and the adb the node's last report said it uses. */
  engine: { adbPath?: string; adb?: AdbStatus }
  applied: NodeDevicesApplied | null
  /** A change is waiting for the node: it is away, or has not answered yet. */
  pending: boolean
  /** Why the node cannot apply its configuration yet (an older Mason). */
  notice?: string
  wda?: WdaStatus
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
  aiChecks: boolean
  aiMaxBudgetUsdPerCall?: number
  installAppHosts: string[]
}

/** A team the Apple team picker lists. */
export interface TestDevicesTeam {
  id: string
  name: string
  /**
   * `ready`: its App Store Connect key is stored. `noKey`: a team of the
   * signed-in Apple ID with no stored key, set up in Settings → Apple.
   * `gone`: the stored choice, no longer a team with a key.
   */
  state: 'ready' | 'noKey' | 'gone'
}

/** `GET /api/v2/settings/testDevices/context`. */
export interface TestDevicesContext {
  /** Every team the picker lists, stored-key teams first, by name. */
  teams: TestDevicesTeam[]
  /** The team WebDriverAgent uses with no choice: the only stored team. */
  automatic?: { id: string; name: string }
  /** With a `gone` choice: the team WebDriverAgent signs with instead, if any. */
  goneFallback?: { id: string; name: string }
  /** Whether the Apple ID is signed in. */
  signedIn: boolean
  /**
   * This cluster's own Mason hosts, which every node lets installApp
   * download from besides the setting's `installAppHosts`.
   */
  masonHosts: string[]
}

/** The `testSecrets` settings area as a read shows it: no value, ever. */
export interface TestSecretsSetting {
  screens: Record<
    string,
    { vncPassword: SecretSet; macosPassword: SecretSet; macosUser?: string }
  >
  shaping: Record<string, SecretSet>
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
  shaping?: DeviceShaping
  leaseMaxSeconds?: number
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
  /** The node's type, which the no-adb error names. */
  nodeType?: string
  /** Present when the node's type has the Android SDK licences accepted: the node may install platform-tools. */
  android?: { nodeType: string; licencesAccepted: true }
}

/** The secrets a node uses, and only those. */
export interface PushedSecrets {
  screen?: { vncPassword: string; macosPassword: string; macosUser?: string }
  shaping?: Record<string, string>
  ai?: { jev?: string; anthropic?: string }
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
  /** The Xcode the build used (`Xcode 27.1`); absent when none could build. */
  xcode?: string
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
  xcode: asOptional(asString),
  at: asNumber,
})

/** `testDevices.config` (master → node): a node's whole configuration. */
export interface TestDevicesConfig {
  revision: number
  devices: PushedDevice[]
  engine: PushedEngine
  adbPath?: string
  secrets?: PushedSecrets
}

/** A device a node shared through its maestro-d hub before the upgrade. */
export interface SeedDevice {
  id: string
  description?: string
  capabilities?: Record<string, unknown>
  shaping?: DeviceShaping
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

export const asShapingCall = asObject<ShapingCall>({
  method: asString,
  url: asString,
  headers: asOptional(asRecordOf(asString)),
  body: asOptional(asUnknown),
  directionValues: asOptional(asRecordOf(asString)),
  insecureSkipVerify: asOptional(asBoolean),
})

export const asDeviceShaping = asObject<DeviceShaping>({
  setTrafficShape: asShapingCall,
  resetTrafficShape: asShapingCall,
})

const asDeviceHold = asObject<DeviceHold>({
  holder: asOptional(asString),
  label: asOptional(asString),
  startsAt: asOptional(asString),
  expiresAt: asOptional(asString),
})

export const asDiscoveredDevice = asObject<DiscoveredDevice>({
  id: asString,
  name: asOptional(asString),
  platform: asOptional(asString),
  kind: asOptional(asString),
  model: asOptional(asString),
  osVersion: asOptional(asString),
  state: asOptional(asString),
  ready: asOptional(asBoolean),
  statusMessage: asOptional(asString),
  lease: asOptional(asDeviceHold),
  reservations: asOptional(asArray(asDeviceHold)),
})

export const asNodeDevice = asObject<NodeDevice>({
  id: asString,
  name: asOptional(asString),
  description: asString,
  capabilities: asOptional(asJsonObject),
  shaping: asOptional(asDeviceShaping),
  leaseMaxSeconds: asOptional(asNumber),
  unshareAfterLease: asBoolean,
  lastSeen: asOptional(
    asObject<DeviceLastSeen>({
      name: asOptional(asString),
      platform: asOptional(asString),
      kind: asOptional(asString),
      model: asOptional(asString),
      osVersion: asOptional(asString),
      at: asNumber,
    }),
  ),
  literalCredential: asOptional(asBoolean),
  createdAt: asNumber,
  updatedAt: asNumber,
})

const asWdaStatus = asObject<WdaStatus>({
  team: asOptional(asString),
  profileExpires: asOptional(asNumber),
  builds: asArray(asObject({ osVersion: asString, digest: asString })),
  state: asValue('ready', 'building', 'failed', 'needsTeam', 'pending'),
  error: asOptional(asString),
  xcode: asOptional(asString),
})

export const asNodeDevicesView = asObject<NodeDevicesView>({
  node: asObject({
    fingerprint: asString,
    name: asString,
    meshName: asOptional(asString),
    role: asValue('master', 'worker', 'host'),
    connected: asBoolean,
    version: asOptional(asString),
  }),
  shared: asArray(asNodeDevice),
  discovered: asArray(
    asObject<DiscoveredDeviceView>({
      ...asDiscoveredDevice.shape,
      shared: asBoolean,
    }),
  ),
  engine: asObject({
    adbPath: asOptional(asString),
    adb: asOptional(asAdbStatus),
  }),
  applied: asEither(
    asNull,
    asObject<NodeDevicesApplied>({
      revision: asNumber,
      at: asNumber,
      error: asOptional(asString),
    }),
  ),
  pending: asBoolean,
  notice: asOptional(asString),
  wda: asOptional(asWdaStatus),
})

export const asTestDevicesSetting = asObject<TestDevicesSetting>({
  leaseMaxMinutes: asNumber,
  reservationLeadHours: asNumber,
  appleTeam: asOptional(asString),
  aiChecks: asBoolean,
  aiMaxBudgetUsdPerCall: asOptional(asNumber),
  installAppHosts: asArray(asString),
})

const asTeamName = asObject({ id: asString, name: asString })

export const asTestDevicesContext = asObject<TestDevicesContext>({
  teams: asArray(
    asObject<TestDevicesTeam>({
      id: asString,
      name: asString,
      state: asValue('ready', 'noKey', 'gone'),
    }),
  ),
  automatic: asOptional(asTeamName),
  goneFallback: asOptional(asTeamName),
  signedIn: asBoolean,
  masonHosts: asOptional(asArray(asString), () => []),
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
  shaping: asOptional(asRecordOf(asSecretSet), () => ({})),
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
  name?: string
  model?: string
  osVersion?: string
  state?: string
  ready?: boolean
  /** What to do about a phone that is connected but not ready; absent when ready. */
  statusMessage?: string
  machine?: string
  description?: string
  lease?: EngineHold
  reservations?: EngineHold[]
  available?: boolean
  maxSec?: number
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
  name: asOptional(asString),
  model: asOptional(asString),
  osVersion: asOptional(asString),
  state: asOptional(asString),
  ready: asOptional(asBoolean),
  statusMessage: asOptional(asString),
  machine: asOptional(asString),
  description: asOptional(asString),
  lease: asOptional(asEngineHold),
  reservations: asOptional(asArray(asEngineHold)),
  available: asOptional(asBoolean),
  maxSec: asOptional(asNumber),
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

/** `POST /api/v2/test-devices/leases`. */
export const asEngineLeaseAnswer = asObject({ lease: asEngineLease })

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
