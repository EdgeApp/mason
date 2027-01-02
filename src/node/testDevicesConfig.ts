import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  asArray,
  asBoolean,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
} from 'cleaners'
import type { MethodTable } from '../link/link.js'
import {
  asBrowserProbe,
  asCapturePermissionView,
  BROWSER_COUNT_MAX,
  BROWSER_SETS,
  type BrowserProbe,
  type CapturePermissionView,
  COMPUTER_DEVICE,
  isConditionerShaping,
  asPushedConditioner,
  type PushedConditioner,
  type DiscoveredDevice,
  type PushedBrowsers,
  type PushedDevice,
  type PushedEngine,
  type SeedDevice,
  type TestDevicesConfig,
  type TestDevicesSeed,
  type TestDevicesSeedAnswer,
  asDeviceAddress,
  asDevicePrep,
  type DevicePrep,
  asWdaBuildRequest,
  type WdaBuildAnswer,
  type WdaBuildRequest,
  type WdaBuilt,
} from '../shared/api/testDevices.js'
import {
  createStageKeychain,
  removeStageKeychain,
  runCommand,
  stageKeychainPath,
  sweepStageKeychains,
  type Command,
} from '../worker/apple/keychain.js'
import { installProfiles, removeProfiles } from '../worker/apple/profiles.js'
import { HEALTH_TIMEOUT_MS, type EngineSupervisor } from './engine.js'
import {
  isDirectory,
  readSeed,
  removedMarker,
  retireSeedShaping,
  testDevicesDir,
} from './testDevicesSeed.js'

/** The engine admin route of the host's iPhone screen-capture permission. */
export const CAPTURE_PERMISSION_PATH = '/v1/host/capture-permission'

/** The most leases a holder session's end tears down at once on a node. */
export const HOLDER_ENDS = 8
/** How long one lease's end may take: its device's teardown runs first. */
const HOLDER_END_TIMEOUT_MS = 240_000

/** A physical iPhone or iPad: what needs the host's capture permission. */
export const isPhysicalIos = (device: DiscoveredDevice): boolean =>
  device.platform === 'ios' && device.kind === 'device'

/** The engine admin route of the host's browser probe; a POST to `/check` probes again. */
export const BROWSERS_PATH = '/v1/host/browsers'

/**
 * A `testDevices.discovered` report's params: the devices, the capture
 * permission when there is one, and the browser probe when the engine has
 * one.
 */
export function discoveredReport(
  devices: DiscoveredDevice[],
  capture: CapturePermissionView | undefined,
  browsers?: BrowserProbe,
): {
  devices: DiscoveredDevice[]
  capture?: CapturePermissionView
  browsers?: BrowserProbe
} {
  return {
    devices,
    ...(capture == null ? {} : { capture }),
    ...(browsers == null ? {} : { browsers }),
  }
}

/** `testDevices.endHolderLeases`'s answer. */
export interface HolderLeasesEnded {
  /** The lease ids ended. */
  ended: string[]
  /** How many leases each session had that ended. */
  holders: Record<string, number>
  /** The sessions to ask for again. */
  owed: string[]
  /** What did not end, each with why. */
  failed: string[]
}

/** What `leasesOnFile` reads of the engine's lease journal. */
const asEngineJournal = asObject({
  leases: asArray(
    asObject({
      id: asString,
      holder: asOptional(asString),
      holderId: asOptional(asString),
      expiresAt: asOptional(asString),
    }),
  ),
})

/** One discovery listing: what a report sends, apart from the relay's `shapedOn`. */
interface Listed {
  devices: DiscoveredDevice[]
  capture: CapturePermissionView | undefined
  browsers: BrowserProbe | undefined
}

/**
 * How long the node waits, after one listing of its engine's devices has
 * finished, before it starts the next one for its discovery report.
 */
export const DISCOVERY_MS = 10_000
/** How long a READY waits for the engine's first devices, for a node that shared every local one. */
export const FIRST_LISTING_MS = 15_000
/**
 * After a capture prime that ended without macOS's answer, how long the
 * node waits before it primes again (the engine's 60 s status cache); each
 * repeat doubles it, up to `CAPTURE_PRIME_MAX_MS`.
 */
export const CAPTURE_PRIME_BACKOFF_MS = 60_000
export const CAPTURE_PRIME_MAX_MS = 30 * 60_000

/** A capture permission state that is macOS's answer, which ends a prime's backoff. */
const captureDecided = (state: CapturePermissionView['state']): boolean =>
  state === 'authorized' || state === 'denied' || state === 'restricted'

/** The engine settings a node applies when no push has come: the engine's own defaults. */
const DEFAULT_ENGINE: PushedEngine = {
  leaseMaxSeconds: 8 * 3600,
  reservationLeadSeconds: 24 * 3600,
  installAppHosts: [],
}

/**
 * The shaping secret that carries masond's relay token: the engine fills
 * `{{secret:CONDITIONER_RELAY}}` in a conditioner device's calls from
 * `shaping.json`, and the relay checks it.
 */
export const RELAY_SECRET = 'CONDITIONER_RELAY'

/** masond's loopback relay as this start runs it: its port and bearer token, new at each start. */
export interface RelayEndpoint {
  port: number
  token: string
}

/**
 * The two calls a device shaped through conditioner `id` runs: the engine
 * sends them to masond's loopback relay, which signs a `merge` shape for
 * the device's address. `needsAddress` tells the engine so: it lists the
 * device shapeable only while the phone has a Wi-Fi address and is neither
 * preparing nor failed, with a `trafficShapingReason` otherwise.
 */
export function relayCalls(
  port: number,
  id: number,
): {
  setTrafficShape: unknown
  resetTrafficShape: unknown
  needsAddress: true
} {
  const url = `http://127.0.0.1:${port}/conditioners/${id}/devices/\${deviceId}/shape`
  const headers = { Authorization: `Bearer {{secret:${RELAY_SECRET}}}` }
  return {
    setTrafficShape: {
      method: 'POST',
      url,
      headers,
      body: {
        mbit: '${mbit}',
        lossPct: '${lossPct}',
        latencyMs: '${latencyMs}',
        jitterMs: '${jitterMs}',
        direction: '${direction}',
      },
    },
    resetTrafficShape: { method: 'DELETE', url, headers },
    needsAddress: true,
  }
}

/** Whether a configuration shapes any offered device through a conditioner. */
const usesRelay = (devices: PushedDevice[]): boolean =>
  devices.some(
    (device) => device.offered && isConditionerShaping(device.shaping),
  )

/** The devices as they are shared: a conditioner's shaping kept, custom calls dropped. */
const shapedDevices = (devices: PushedDevice[]): PushedDevice[] =>
  devices.map(({ shaping, ...device }) => ({
    ...device,
    ...(isConditionerShaping(shaping) ? { shaping } : {}),
    offered: device.offered !== false,
  }))

/** The ids of the devices with custom calls, as Mason 2.19 stored and pushed them. */
const customShaped = (devices: PushedDevice[]): string[] =>
  devices
    .filter(({ shaping }) => shaping != null && !isConditionerShaping(shaping))
    .map((device) => device.id)

/** `<data>/test-devices/state.json`: the last configuration applied, without its secrets. */
interface State {
  revision: number
  appliedAt: number
  devices: PushedDevice[]
  engine: PushedEngine
  adbPath?: string
  /** Which secret files the configuration names. */
  secretFiles: { shaping: boolean; jev: boolean; anthropic: boolean }
  /** The SHA-256 of the `computer.json` masond wrote, while it has one there. */
  computerSha256?: string
  /** The browsers the engine lists, per set; absent when none is pushed. */
  browsers?: PushedBrowsers
}

/**
 * A set's browser count, as the engine's strict parse takes it: a whole
 * number from 0 to 16. Any other would make the engine refuse the whole
 * config.json and keep its last good one, so the push is refused here.
 */
function asBrowserCount(raw: unknown): number {
  const count = asNumber(raw)
  if (!Number.isInteger(count) || count < 0 || count > BROWSER_COUNT_MAX)
    throw new TypeError(
      `Expected a whole number from 0 to ${BROWSER_COUNT_MAX}, got ${count}`,
    )
  return count
}

const asConfig = asObject({
  revision: asNumber,
  devices: asArray(
    asObject({
      id: asString,
      name: asOptional(asString),
      description: asOptional(asString),
      capabilities: asOptional(asUnknown),
      shaping: asOptional(asUnknown),
      leaseMaxSeconds: asOptional(asNumber),
      autoRestart: asOptional(asBoolean),
      offered: asOptional(asBoolean, true),
    }),
  ),
  engine: asObject({
    leaseMaxSeconds: asNumber,
    reservationLeadSeconds: asNumber,
    wda: asOptional(
      asObject({ teamId: asString, bundleId: asOptional(asString) }),
    ),
    installAppHosts: asOptional(asArray(asString), []),
    aiMaxBudgetUsdPerCall: asOptional(asNumber),
  }),
  adbPath: asOptional(asString),
  browsers: asOptional(
    asObject({
      generic: asOptional(asBrowserCount, 0),
      gpu: asOptional(asBrowserCount, 0),
      videoDecode: asOptional(asBrowserCount, 0),
      hevc: asOptional(asBrowserCount, 0),
    }),
  ),
  secrets: asOptional(
    asObject({
      screen: asOptional(
        asObject({
          vncPassword: asString,
          macosPassword: asString,
          macosUser: asOptional(asString),
        }),
      ),
      ai: asOptional(
        asObject({
          jev: asOptional(asString),
          anthropic: asOptional(asString),
        }),
      ),
      conditioners: asOptional(asObject(asPushedConditioner)),
    }),
  ),
})

const sha256 = (data: string | Buffer): string =>
  createHash('sha256').update(data).digest('hex')

/** Writes a file whole, at mode 0600, through a temporary file and a rename. */
export function writeAtomic(file: string, data: string): void {
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(temporary, data, { mode: 0o600, flag: 'wx' })
  chmodSync(temporary, 0o600)
  renameSync(temporary, file)
}

const readText = (file: string): string | undefined => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

/** The directory an adb path puts first on the engine's `PATH`: itself when it is one, else its parent. */
export function adbDirectory(adbPath: string | undefined): string | undefined {
  if (adbPath == null || adbPath === '') return undefined
  if (adbPath.length > 1 && adbPath.endsWith('/'))
    return adbPath.replace(/\/+$/, '')
  return isDirectory(adbPath) ? adbPath : path.dirname(adbPath)
}

/** A duration as `config.json` takes it. */
const seconds = (n: number): string => `${Math.round(n)}s`

/**
 * A node's side of its device configuration: the master's pushes written
 * into the engine's `config.json` (a cache), the secrets it uses under
 * `<data>/test-secrets/` (0600, apart from `config.json`), the screen's
 * `computer.json` (kept apart from the local daemon's own), the adb path
 * on the engine's `PATH`, discovery reports of the engine's own devices,
 * leases ended on request, the first-boot seed applied at READY as
 * revision 0 and answered to the master until its first push, and the files removed when
 * the node is removed.
 */
export class TestDevicesNode {
  private state: State | undefined
  private lastReport: string | undefined
  /**
   * The engine's browser probe as last read: a failed read reports it
   * again, so a moment's admin-socket error does not erase the master's.
   */
  private lastBrowsers: BrowserProbe | undefined
  /**
   * The latest prime that has had no answer from macOS: its backoff delay,
   * when the next prime may go (unset while the prime's request is still
   * open: the backoff starts when the node sees it end), and whether a
   * repeat was said.
   */
  private capturePrime:
    | { next?: number; delay: number; repeatSaid: boolean }
    | undefined
  /**
   * The `promptedAt` of the waiting prompt the node last primed again for
   * an accept, so it asks once per prompt.
   */
  private captureAcceptAsked: string | undefined
  /** The engine's last listing was not JSON: said once, until one is read. */
  private listingUnreadable = false
  /** `ready()` has started the discovery loop. */
  private looping = false
  /** The discovery listing in flight: one at a time, joined by every caller. */
  private listing: Promise<Listed | undefined> | undefined
  /** Starts the next listing, `discoveryMs` after the last one finished. */
  private nextListing: NodeJS.Timeout | undefined
  private stopped = false
  private applying: Promise<unknown> = Promise.resolve()
  private readyWaiters: Array<() => void> = []
  private wdaRunning: Promise<void> | undefined
  /** The `buildId` of the WebDriverAgent build that runs, named in a refusal. */
  private wdaRunningId: string | undefined
  /** Stops the running WebDriverAgent build, so its cleanup runs before the process ends. */
  private wdaAbort: AbortController | undefined
  /** What interrupted builds left being removed: no build starts before it ends. */
  private wdaRecovery: Promise<void> | undefined
  constructor(
    private readonly options: {
      /** The node's data directory. */
      dir: string
      engine: () => EngineSupervisor | undefined
      /**
       * Sends a discovery report to the master, with the host's capture
       * permission while it has a physical iPhone; false while it cannot
       * (the link is down).
       */
      report: (
        devices: DiscoveredDevice[],
        capture: CapturePermissionView | undefined,
        browsers?: BrowserProbe,
      ) => boolean
      log: (line: string) => void
      discoveryMs?: number
      firstListingMs?: number
      /** The clock, for the capture prime's backoff. */
      now?: () => number
      /** Sends `testDevices.wdaBuilt` to the master; false while it cannot. */
      built?: (event: WdaBuilt) => boolean
      /** The tools the WebDriverAgent build runs, and where. */
      wda?: WdaBuildTools
      /** masond's conditioner relay, once it listens. */
      relay?: () => RelayEndpoint | undefined
      /**
       * The conditioners the relay has addresses shaped on, which the
       * report sends (`report` adds them): a change is reported.
       */
      shapedOn?: () => number[]
      /** A push was applied (the relay retries a reset it could not do). */
      applied?: () => void
    },
  ) {
    this.state = this.readState()
  }

  private get stateDir(): string {
    return testDevicesDir(this.options.dir)
  }
  private get statePath(): string {
    return path.join(this.stateDir, 'state.json')
  }
  private get secretsDir(): string {
    return path.join(this.options.dir, 'test-secrets')
  }
  private home(): string | undefined {
    return this.options.engine()?.home
  }
  /** `<data>/test-secrets/conditioners.json`: the conditioners' node keys, which only the relay reads. */
  get conditionersFile(): string {
    return path.join(this.secretsDir, 'conditioners.json')
  }

  /** The conditioners the last push named, by id, from `conditioners.json`. */
  conditioners(): Record<string, PushedConditioner> {
    const text = readText(this.conditionersFile)
    if (text == null) return {}
    try {
      return asObject(asPushedConditioner)(JSON.parse(text))
    } catch {
      return {}
    }
  }

  /** The conditioner a device's applied shaping names, if it is shaped through one. */
  conditionerOf(device: string): number | undefined {
    const shaping = this.state?.devices.find(
      (entry) => entry.id === device && entry.offered,
    )?.shaping
    return isConditionerShaping(shaping) ? shaping.conditioner : undefined
  }

  /**
   * Writes `shaping.json`: this start's relay token as `CONDITIONER_RELAY`
   * while a device is shaped through a conditioner; otherwise there is no
   * file. Answers whether the file exists after.
   */
  private writeShapingSecrets(devices: PushedDevice[]): boolean {
    const file = path.join(this.secretsDir, 'shaping.json')
    const relay = this.options.relay?.()
    if (relay == null || !usesRelay(devices)) {
      rmSync(file, { force: true })
      return false
    }
    mkdirSync(this.secretsDir, { recursive: true, mode: 0o700 })
    writeAtomic(file, JSON.stringify({ [RELAY_SECRET]: relay.token }))
    return true
  }

  private readState(): State | undefined {
    const text = readText(this.statePath)
    if (text == null) return undefined
    try {
      return JSON.parse(text) as State
    } catch {
      return undefined
    }
  }

  /** The link methods a worker or a host answers its master with. */
  methods(): MethodTable {
    return {
      requests: {
        'testDevices.config': async (params) => await this.apply(params),
        'testDevices.endLeases': async (params) =>
          await this.endLeases(
            asObject({ devices: asArray(asString) })(params).devices,
          ),
        'testDevices.endHolderLeases': async (params): Promise<unknown> => {
          const { sub, holderIds } = asObject({
            sub: asString,
            holderIds: asArray(asString),
          })(params)
          return await this.endHolderLeases(sub, holderIds)
        },
        'testDevices.seed': async () => await this.seedAnswer(),
        'testDevices.wdaBuild': async (params) => await this.wdaBuild(params),
        'testDevices.browserCheck': async () => await this.browserCheck(),
      },
      events: {},
      streams: {},
    }
  }

  /**
   * At masond's start, before the engine is spawned: the adb path's
   * directory goes first on its `PATH`, and `config.json` is rewritten
   * from `state.json` when they differ (a local edit does not stick). The
   * custom shaping calls an earlier Mason kept leave the seed and the state.
   */
  start(): void {
    const seeded = retireSeedShaping(this.options.dir)
    if (this.state == null) this.logCustomShaping(seeded)
    const engine = this.options.engine()
    if (engine == null || this.state == null) return
    engine.setPathPrefix(adbDirectory(this.state.adbPath), false)
    const custom = customShaped(this.state.devices)
    this.logCustomShaping(custom)
    if (custom.length > 0) {
      this.state = { ...this.state, devices: shapedDevices(this.state.devices) }
      writeAtomic(this.statePath, JSON.stringify(this.state) + '\n')
    }
    // This start's relay token, before the engine can send a shape; a file
    // no device needs (an earlier Mason's) goes.
    const shaping = this.writeShapingSecrets(this.state.devices)
    if (shaping !== this.state.secretFiles.shaping) {
      this.state = {
        ...this.state,
        secretFiles: { ...this.state.secretFiles, shaping },
      }
      writeAtomic(this.statePath, JSON.stringify(this.state) + '\n')
    }
    this.rewriteConfig()
  }

  /**
   * Stops the node: a running WebDriverAgent build is stopped, and its
   * cleanup (the keychain off the search list, the profile, the project
   * copy) is awaited, as is a recovery under way.
   */
  async stop(): Promise<void> {
    this.stopShort()
    this.wdaAbort?.abort(new Error('The node is stopping'))
    await this.wdaRecovery
    await this.wdaRunning
  }

  private stopShort(): void {
    this.stopped = true
    clearTimeout(this.nextListing)
    this.nextListing = undefined
    for (const wake of this.readyWaiters) wake()
    this.readyWaiters = []
  }

  /**
   * The engine said READY: a node that has applied nothing yet applies its
   * seed as revision 0; the configuration is checked against `state.json`;
   * the engine's devices are listed and reported, and from then on each
   * listing starts `discoveryMs` after the previous one finished.
   */
  ready(): void {
    void (async (): Promise<void> => {
      try {
        if (this.state == null) await this.applySeed()
        else this.rewriteConfig()
      } catch (error) {
        this.options.log(
          `testDevices: could not apply the seed: ${(error as Error)?.message ?? String(error)}`,
        )
      }
      for (const wake of this.readyWaiters) wake()
      this.readyWaiters = []
      if (this.stopped) return
      this.looping = true
      // Joins a listing in flight, or starts one (which cancels an armed
      // timer); the timer is armed from that listing's end.
      await this.discover(false)
    })()
  }

  /**
   * The link came up: the last report goes again, from the listing in
   * flight or a new one, even when it reads as the last one did.
   */
  linkUp(): void {
    void this.discover(true)
  }

  /**
   * Something the report carries changed (the relay's `shapedOn`): once the
   * loop runs, it goes now if it differs, from the listing in flight or a
   * new one.
   */
  reportNow(): void {
    if (this.looping) void this.discover(false)
  }

  /** A device's `trafficShaping`: the relay's calls for its conditioner (none while the relay is not up). */
  private trafficShaping(device: PushedDevice): unknown {
    if (!isConditionerShaping(device.shaping)) return undefined
    const relay = this.options.relay?.()
    return relay == null
      ? undefined
      : relayCalls(relay.port, device.shaping.conditioner)
  }

  /** `config.json`'s text for a state. */
  configText(state: State): string {
    const shaping = path.join(this.secretsDir, 'shaping.json')
    const config: Record<string, unknown> = {
      hubDevices: state.devices
        .filter((device) => device.offered)
        .map((device) => ({
          id: device.id,
          ...(device.name == null ? {} : { name: device.name }),
          ...(device.description == null || device.description === ''
            ? {}
            : { description: device.description }),
          ...(device.capabilities == null
            ? {}
            : { capabilities: device.capabilities }),
          ...(this.trafficShaping(device) == null
            ? {}
            : { trafficShaping: this.trafficShaping(device) }),
          ...(device.leaseMaxSeconds == null
            ? {}
            : { leaseMax: seconds(device.leaseMaxSeconds) }),
          // On is left out, so an engine from before the field takes the file.
          ...(device.autoRestart === false ? { autoRestart: false } : {}),
        })),
      engine: {
        leaseMax: seconds(state.engine.leaseMaxSeconds),
        reservationLead: seconds(state.engine.reservationLeadSeconds),
        ...(state.engine.wda == null ? {} : { wda: state.engine.wda }),
      },
    }
    // The block only with a browser in it: every other node's file is as before.
    const browsers = state.browsers
    if (browsers != null && BROWSER_SETS.some((set) => browsers[set] > 0))
      config.browsers = Object.fromEntries(
        BROWSER_SETS.map((set) => [set, browsers[set]]),
      )
    if (state.secretFiles.shaping) config.secretsFile = shaping
    if (state.engine.installAppHosts.length > 0)
      config.installApp = { allowHosts: state.engine.installAppHosts }
    // An ai block names at least one key file, or the engine refuses the file.
    if (state.secretFiles.jev || state.secretFiles.anthropic)
      config.ai = {
        ...(state.secretFiles.jev
          ? { jevKeyFile: path.join(this.secretsDir, 'jev.key') }
          : {}),
        ...(state.secretFiles.anthropic
          ? { anthropicKeyFile: path.join(this.secretsDir, 'anthropic.key') }
          : {}),
        ...(state.engine.aiMaxBudgetUsdPerCall == null
          ? {}
          : { maxBudgetUsdPerCall: state.engine.aiMaxBudgetUsdPerCall }),
      }
    return JSON.stringify(config, null, 2) + '\n'
  }

  /** Rewrites `config.json` from the saved state when the file differs. */
  private rewriteConfig(): void {
    const home = this.home()
    if (home == null || this.state == null) return
    const file = path.join(home, 'config.json')
    const text = this.configText(this.state)
    if (readText(file) === text) return
    mkdirSync(home, { recursive: true })
    writeAtomic(file, text)
    this.options.log(
      'testDevices: config.json differed from the configuration; rewrote it',
    )
  }

  /**
   * Applies a push, one at a time. `first` applies it only when nothing
   * has been applied yet (the seed's revision 0, which a push that came
   * first replaces).
   */
  async apply(
    params: unknown,
    first = false,
  ): Promise<{ revision: number; appliedAt: number; warning?: string }> {
    const run = async (): Promise<{
      revision: number
      appliedAt: number
      warning?: string
    }> =>
      first && this.state != null
        ? { revision: this.state.revision, appliedAt: this.state.appliedAt }
        : this.applyNow(params)
    const next = this.applying.then(run, run)
    this.applying = next
    return await next
  }

  private logCustomShaping(ids: string[]): void {
    if (ids.length > 0)
      this.options.log(
        `testDevices: shared without shaping, custom traffic-shaping calls are no longer supported: ${ids.join(', ')}`,
      )
  }

  private applyNow(params: unknown): {
    revision: number
    appliedAt: number
    warning?: string
  } {
    const config = asConfig(params) as unknown as TestDevicesConfig
    const engine = this.options.engine()
    if (engine == null) throw new Error('This node runs no device engine')
    const home = engine.home
    mkdirSync(home, { recursive: true })
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    chmodSync(this.stateDir, 0o700)
    // The secrets this node uses, and only those.
    const secrets = config.secrets ?? {}
    const devices = shapedDevices(config.devices)
    // A master of Mason 2.19 or earlier may still push calls of a device's own.
    this.logCustomShaping(customShaped(config.devices))
    mkdirSync(this.secretsDir, { recursive: true, mode: 0o700 })
    chmodSync(this.secretsDir, 0o700)
    const secretFile = (name: string, value: string | undefined): boolean => {
      const file = path.join(this.secretsDir, name)
      if (value == null) {
        rmSync(file, { force: true })
        return false
      }
      writeAtomic(file, value)
      return true
    }
    // The conditioners' node keys: the relay's alone, never named by config.json.
    secretFile(
      'conditioners.json',
      secrets.conditioners == null ||
        Object.keys(secrets.conditioners).length === 0
        ? undefined
        : JSON.stringify(secrets.conditioners),
    )
    const secretFiles = {
      shaping: this.writeShapingSecrets(devices),
      jev: secretFile('jev.key', secrets.ai?.jev),
      anthropic: secretFile('anthropic.key', secrets.ai?.anthropic),
    }
    const previous = this.state
    const screenShared = config.devices.some(
      (device) => device.id === COMPUTER_DEVICE && device.offered,
    )
    let computerSha256 = previous?.computerSha256
    let warning: string | undefined
    if (screenShared && secrets.screen != null) {
      const written = this.writeComputer(
        home,
        JSON.stringify(secrets.screen) + '\n',
        computerSha256,
      )
      computerSha256 = written.sha256
      warning = written.warning
    } else {
      warning = this.removeComputer(home, computerSha256)
      computerSha256 = undefined
    }
    const state: State = {
      revision: config.revision,
      appliedAt: Date.now(),
      devices,
      engine: {
        ...config.engine,
        installAppHosts: config.engine.installAppHosts ?? [],
      },
      ...(config.adbPath == null ? {} : { adbPath: config.adbPath }),
      secretFiles,
      ...(computerSha256 == null ? {} : { computerSha256 }),
      ...(config.browsers == null ? {} : { browsers: config.browsers }),
    }
    writeAtomic(this.statePath, JSON.stringify(state) + '\n')
    this.state = state
    // The master pushes only once it has adopted the seed: it is answered.
    if (state.revision >= 1 && !existsSync(this.seededFile)) {
      const seed = readSeed(this.options.dir)
      if (seed != null)
        writeAtomic(
          this.seededFile,
          JSON.stringify({ source: seed.source, at: Date.now() }) + '\n',
        )
    }
    const file = path.join(home, 'config.json')
    const text = this.configText(state)
    if (readText(file) !== text) writeAtomic(file, text)
    // A new adb path restarts the engine once with its directory first on PATH.
    if (adbDirectory(previous?.adbPath) !== adbDirectory(state.adbPath))
      engine.setPathPrefix(adbDirectory(state.adbPath), true)
    if (warning != null) this.options.log(`testDevices: ${warning}`)
    this.options.applied?.()
    return {
      revision: state.revision,
      appliedAt: state.appliedAt,
      ...(warning == null ? {} : { warning }),
    }
  }

  private get localComputer(): string {
    return path.join(this.stateDir, 'computer.local.json')
  }

  /**
   * Writes the screen's `computer.json`. One masond did not write (no
   * hash recorded) is moved to `computer.local.json` first; one changed
   * since masond wrote it is left in place.
   */
  private writeComputer(
    home: string,
    text: string,
    recorded: string | undefined,
  ): { sha256?: string; warning?: string } {
    const file = path.join(home, 'computer.json')
    const current = existsSync(file) ? readFileSync(file) : undefined
    if (current != null) {
      if (recorded == null) {
        if (!existsSync(this.localComputer))
          writeAtomic(this.localComputer, current.toString('utf8'))
        rmSync(file, { force: true })
      } else if (sha256(current) !== recorded) {
        return {
          sha256: recorded,
          warning: `computer.json on ${this.nodeLabel()} was changed locally; it was left in place`,
        }
      }
    }
    writeAtomic(file, text)
    return { sha256: sha256(text) }
  }

  /** Deletes the `computer.json` masond wrote, if unchanged, and puts the local one back. */
  private removeComputer(
    home: string,
    recorded: string | undefined,
  ): string | undefined {
    const file = path.join(home, 'computer.json')
    if (recorded == null) return undefined
    if (existsSync(file)) {
      if (sha256(readFileSync(file)) !== recorded)
        return `computer.json on ${this.nodeLabel()} was changed locally; it was left in place`
      rmSync(file, { force: true })
    }
    if (existsSync(this.localComputer)) {
      writeAtomic(file, readFileSync(this.localComputer, 'utf8'))
      rmSync(this.localComputer, { force: true })
    }
    return undefined
  }

  private nodeLabel(): string {
    return this.options.engine()?.name ?? 'this node'
  }

  /**
   * `testDevices.wdaBuild`: starts building WebDriverAgent with the
   * master's identity and profile, once per iOS version of the shared
   * iPhones, and answers at once; the build's end is the
   * `testDevices.wdaBuilt` event. A build already running (named in
   * `running`), a node that is not a Mac, or one with no engine or shared
   * iPhone answers `started: false`.
   */
  async wdaBuild(params: unknown): Promise<WdaBuildAnswer> {
    const request = asWdaBuildRequest(params)
    const refuse = (error: string): WdaBuildAnswer => ({
      buildId: request.buildId,
      started: false,
      error,
    })
    if ((this.options.wda?.platform ?? process.platform) !== 'darwin')
      return refuse(
        `WebDriverAgent builds on macOS only, and ${this.nodeLabel()} is not a Mac`,
      )
    if (this.wdaRunning != null)
      return {
        ...refuse(
          `A WebDriverAgent build is already running on ${this.nodeLabel()}`,
        ),
        ...(this.wdaRunningId == null ? {} : { running: this.wdaRunningId }),
      }
    const engine = this.options.engine()
    const binary = engine?.binaryPath
    if (engine == null || binary == null)
      return refuse(`${this.nodeLabel()} runs no engine`)
    let project: string
    try {
      project = wdaProject(binary)
    } catch (error) {
      return refuse((error as Error).message)
    }
    const offered = new Set(
      (this.state?.devices ?? [])
        .filter((device) => device.offered)
        .map((device) => device.id),
    )
    // One shared iPhone per iOS version: the build is per version.
    const versions = new Map<string, string>()
    for (const device of (await this.ownDevices()) ?? [])
      if (
        device.platform === 'ios' &&
        device.kind === 'device' &&
        offered.has(device.id) &&
        device.osVersion != null &&
        !versions.has(device.osVersion)
      )
        versions.set(device.osVersion, device.id)
    if (versions.size === 0)
      return refuse(`${this.nodeLabel()} shares no iPhone it can see`)
    if (this.wdaRunning != null)
      return {
        ...refuse(
          `A WebDriverAgent build is already running on ${this.nodeLabel()}`,
        ),
        ...(this.wdaRunningId == null ? {} : { running: this.wdaRunningId }),
      }
    if (this.stopped) return refuse(`${this.nodeLabel()} is stopping`)
    // The build's end can never reject into the void: its cleanups are
    // guarded, and whatever else throws is logged here. It starts once
    // what interrupted builds left is gone.
    const abort = new AbortController()
    this.wdaAbort = abort
    const run = this.recoverWda()
      .then(
        async () =>
          await this.buildWda(
            request,
            project,
            engine.home,
            [...versions],
            abort.signal,
          ),
      )
      .catch((error: unknown) => {
        this.options.log(
          `WebDriverAgent: the build ${request.buildId} ended with an error: ${(error as Error)?.message ?? String(error)}`,
        )
      })
      .finally(() => {
        this.wdaRunning = undefined
        this.wdaRunningId = undefined
        if (this.wdaAbort === abort) this.wdaAbort = undefined
      })
    this.wdaRunning = run
    this.wdaRunningId = request.buildId
    return { buildId: request.buildId, started: true }
  }

  /** Waits for a WebDriverAgent build that is running, if one is. */
  async wdaIdle(): Promise<void> {
    await this.wdaRunning
  }

  /** Whether a WebDriverAgent build is running: an update waits for it. */
  wdaBusy(): boolean {
    return this.wdaRunning != null
  }

  /**
   * At the node's start, before any build: removes what WebDriverAgent
   * builds cut off by a restart or a kill left behind. Each `<data>/tmp/wda-*`
   * folder's keychain goes off the search list and is deleted, the profiles
   * its record names are removed, and the folder goes. Then every other Mason
   * stage keychain under the data directory on the search list that no build
   * or stage of this process owns (one from an older Mason) is removed. Each
   * is named in the log. Once per node; never rejects.
   */
  recoverWda(): Promise<void> {
    this.wdaRecovery ??= this.recoverWdaNow()
    return this.wdaRecovery
  }

  private async recoverWdaNow(): Promise<void> {
    if ((this.options.wda?.platform ?? process.platform) !== 'darwin') return
    const tools = this.options.wda ?? {}
    const run = tools.run ?? runCommand
    const remove = tools.remove ?? removeTree
    const log = this.options.log
    const message = (error: unknown): string =>
      (error as Error)?.message ?? String(error)
    const scratchRoot = path.join(this.options.dir, 'tmp')
    let left: string[] = []
    try {
      left = readdirSync(scratchRoot).filter((name) => name.startsWith('wda-'))
    } catch {
      // No scratch folder: nothing was left.
    }
    for (const name of left) {
      const scratch = path.join(scratchRoot, name)
      const keychain = stageKeychainPath(scratch, 'wda')
      const record = readWdaRecord(scratch)
      const notes: string[] = []
      try {
        await removeStageKeychain(keychain, run)
      } catch (error) {
        notes.push(`the keychain: ${message(error)}`)
      }
      try {
        removeProfiles(record.profiles)
      } catch (error) {
        notes.push(`the installed profile: ${message(error)}`)
      }
      try {
        remove(scratch)
      } catch (error) {
        notes.push(`the project copy: ${message(error)}`)
      }
      log(
        `WebDriverAgent: an interrupted build left ${scratch}; removed its keychain ${keychain}` +
          (record.profiles.length === 0
            ? ''
            : ` and its profiles ${record.profiles.join(', ')}`) +
          (notes.length === 0 ? '' : `; not removed: ${notes.join('; ')}`),
      )
    }
    try {
      for (const keychain of await sweepStageKeychains(this.options.dir, run))
        log(
          `WebDriverAgent: removed the orphaned keychain ${keychain} from the search list`,
        )
    } catch (error) {
      log(
        `WebDriverAgent: could not check the keychain search list: ${message(error)}`,
      )
    }
  }

  private async buildWda(
    request: WdaBuildRequest,
    project: string,
    engineHome: string,
    versions: Array<[string, string]>,
    signal: AbortSignal,
  ): Promise<void> {
    const tools = this.options.wda ?? {}
    const run = tools.run ?? runCommand
    const xcodebuild = tools.xcodebuild ?? runXcodebuild
    const remove = tools.remove ?? removeTree
    const log = this.options.log
    const scratchRoot = path.join(this.options.dir, 'tmp')
    mkdirSync(scratchRoot, { recursive: true, mode: 0o700 })
    const scratch = mkdtempSync(path.join(scratchRoot, 'wda-'))
    let keychain: string | undefined
    let profiles: string[] = []
    let event: WdaBuilt
    try {
      signal.throwIfAborted()
      const copy = path.join(scratch, 'WebDriverAgent')
      if (!existsSync(path.join(project, 'WebDriverAgent.xcodeproj')))
        throw new Error(
          `The engine's WebDriverAgent project was not found at ${project}`,
        )
      cpSync(project, copy, {
        recursive: true,
        filter: (source) => path.basename(source) !== '.git',
      })
      log(`WebDriverAgent: copied the engine's project ${project} to ${copy}`)
      await signWdaProject(
        copy,
        {
          team: request.teamId,
          bundleId: request.bundleId,
          profileName: request.profile.name,
        },
        run,
      )
      const keychainPath = stageKeychainPath(scratch, 'wda')
      // A keychain left by an earlier build would lock itself on the
      // search list and stall every keychain search on the Mac.
      for (const orphan of await sweepStageKeychains(this.options.dir, run))
        log(
          `WebDriverAgent: removed the orphaned keychain ${orphan} from the search list`,
        )
      signal.throwIfAborted()
      // Recorded first, so a restart before the end still removes it all.
      writeWdaRecord(scratch, [])
      keychain = keychainPath
      await createStageKeychain(
        keychainPath,
        {
          certificate: request.certificate,
          privateKey: request.privateKey,
          sha1: request.sha1,
        },
        run,
      )
      // The key is in the keychain now; this process forgets it.
      request.privateKey = ''
      profiles = installProfiles(
        { profiles: [request.profile], platform: 'ios' },
        tools.userHome ?? homedir(),
      )
      writeWdaRecord(scratch, profiles)
      signal.throwIfAborted()
      log(
        `WebDriverAgent: building in the keychain ${keychainPath}, with the profile ${request.profile.name}`,
      )
      const xcodeMajor = parseXcodeMajor(
        await xcodebuild(['-version'], undefined, signal).catch(() => ''),
      )
      const builds: Array<{ osVersion: string; digest: string }> = []
      for (const [osVersion, udid] of versions) {
        const buildDir = path.join(
          engineHome,
          'cache',
          'wda-builds',
          wdaCacheName(osVersion, request.teamId, request.bundleId),
        )
        const derivedData = path.join(buildDir, 'DerivedData')
        mkdirSync(buildDir, { recursive: true })
        await xcodebuild(
          wdaBuildArguments({
            project: path.join(copy, 'WebDriverAgent.xcodeproj'),
            udid,
            derivedData,
            keychain: keychainPath,
            xcodeMajor,
          }),
          path.join(scratch, `build-ios${osVersion}.log`),
          signal,
        )
        signal.throwIfAborted()
        const xctestrun = findXctestrun(derivedData)
        if (xctestrun == null)
          throw new Error(
            `xcodebuild made no .xctestrun under ${derivedData}/Build/Products`,
          )
        writeFileSync(path.join(buildDir, '.built-here'), '')
        builds.push({
          osVersion,
          digest: createHash('sha256')
            .update(readFileSync(xctestrun))
            .digest('hex'),
        })
        log(`WebDriverAgent: built for iOS ${osVersion} in ${buildDir}`)
      }
      event = { buildId: request.buildId, builds, at: Date.now() }
    } catch (error) {
      event = {
        buildId: request.buildId,
        error: (error as Error)?.message ?? String(error),
        at: Date.now(),
      }
      log(`WebDriverAgent: the build failed: ${event.error}`)
    } finally {
      request.privateKey = ''
      if (keychain != null)
        await removeStageKeychain(keychain, run).catch(() => undefined)
      // A cleanup that fails (a file still held, a permission changed) is
      // logged; the build's end still reaches the master.
      const left: string[] = []
      try {
        removeProfiles(profiles)
      } catch (error) {
        left.push(
          `the installed profile: ${(error as Error)?.message ?? String(error)}`,
        )
      }
      try {
        remove(scratch)
      } catch (error) {
        left.push(
          `the project copy ${scratch}: ${(error as Error)?.message ?? String(error)}`,
        )
      }
      log(
        left.length === 0
          ? 'WebDriverAgent: removed the build keychain, the installed profile and the project copy'
          : `WebDriverAgent: removed the build keychain; not removed: ${left.join('; ')}`,
      )
    }
    if (this.options.built?.(event) !== true)
      log('WebDriverAgent: the master is away; it did not hear the build end')
    if (event.error == null) await this.prepareIphones()
  }

  /**
   * After a WebDriverAgent build: each shared iPhone the engine lists as
   * `failed`, or `ready` with no address, is prepared again at once with
   * the build, rather than at its next retry. A refusal (the phone is in
   * use, an engine without the route) is logged and left to the retry.
   */
  private async prepareIphones(): Promise<void> {
    const engine = this.options.engine()
    if (engine == null) return
    const offered = new Set(
      (this.state?.devices ?? [])
        .filter((device) => device.offered)
        .map((device) => device.id),
    )
    for (const device of (await this.ownDevices()) ?? []) {
      if (
        device.platform !== 'ios' ||
        device.kind !== 'device' ||
        !offered.has(device.id) ||
        !(
          device.prep?.state === 'failed' ||
          (device.prep?.state === 'ready' && device.address == null)
        )
      )
        continue
      try {
        const answer = await engine.admin(
          'POST',
          `/v1/devices/${encodeURIComponent(device.id)}/prepare`,
        )
        this.options.log(
          answer.status === 200
            ? `WebDriverAgent: preparing ${device.id} again with the new build`
            : `WebDriverAgent: ${device.id} was not prepared again (${answer.status}); its retry will`,
        )
      } catch (error) {
        this.options.log(
          `WebDriverAgent: ${device.id} was not prepared again: ${(error as Error)?.message ?? String(error)}`,
        )
      }
    }
  }

  /**
   * The engine's own devices (no cloud device, no mesh peer's), as the master
   * is told of them. The engine answers from its last discovery, a few
   * seconds old at most on an idle node; `fresh` waits for a new one.
   */
  async ownDevices(
    options: { fresh?: boolean } = {},
  ): Promise<DiscoveredDevice[] | undefined> {
    const engine = this.options.engine()
    if (engine == null || engine.status().state !== 'running') return undefined
    let body: string
    try {
      const answer = await engine.admin(
        'GET',
        '/v1/devices',
        options.fresh === true
          ? {
              headers: { 'Cache-Control': 'no-cache' },
              // It may wait for the discovery in flight and then its own.
              timeoutMs: 2 * HEALTH_TIMEOUT_MS,
            }
          : {},
      )
      if (answer.status !== 200) return undefined
      body = answer.body
    } catch {
      return undefined
    }
    // A listing that is not JSON is a skipped report, said once, not a crash.
    let listed: unknown[] | undefined
    try {
      listed = asMaybe(asObject({ devices: asArray(asUnknown) }))(
        JSON.parse(body) as unknown,
      )?.devices
    } catch (error) {
      if (!this.listingUnreadable)
        this.options.log(
          `testDevices: the engine's device listing is not JSON: ${(error as Error)?.message ?? String(error)}`,
        )
      this.listingUnreadable = true
      return undefined
    }
    this.listingUnreadable = false
    if (listed == null) return undefined
    return ownDevices(listed, engine.name)
  }

  /**
   * An Android phone as the engine lists it after reading its Wi-Fi
   * address and MAC again now (`POST /v1/devices/{id}/address`: one adb
   * shell, also during a lease). Throws when the engine is not running or
   * does not answer 200, with its words.
   */
  async addressNow(id: string): Promise<DiscoveredDevice> {
    const engine = this.options.engine()
    if (engine == null || engine.status().state !== 'running')
      throw new Error('the engine is not running')
    const answer = await engine.admin(
      'POST',
      `/v1/devices/${encodeURIComponent(id)}/address`,
    )
    let body: unknown
    try {
      body = JSON.parse(answer.body) as unknown
    } catch {
      body = undefined
    }
    const object =
      body != null && typeof body === 'object'
        ? (body as { device?: unknown; error?: { message?: unknown } })
        : {}
    if (answer.status !== 200) {
      const message = object.error?.message
      throw new Error(
        `the engine answered ${answer.status}${typeof message === 'string' ? `: ${message}` : ''}`,
      )
    }
    const device = ownDevices(
      object.device == null ? [] : [object.device],
      engine.name,
    )[0]
    if (device == null)
      throw new Error('the engine answered no device it can name')
    return device
  }

  /**
   * Lists the engine's devices (joining the listing in flight) and reports
   * them when they changed, or always with `force` (link up). Never
   * rejects: its callers do not wait for it.
   */
  private async discover(force: boolean): Promise<void> {
    if (this.stopped) return
    const listed = await this.list()
    if (listed == null || this.stopped) return
    try {
      this.report(listed, force)
    } catch (error) {
      this.couldNotReport(error)
    }
  }

  /**
   * The discovery listing: the one in flight, or a new one, which cancels
   * the armed timer. Once the loop runs, the timer is armed when the
   * listing finishes, so the next one starts `discoveryMs` after it.
   */
  private async list(): Promise<Listed | undefined> {
    if (this.listing != null) return await this.listing
    clearTimeout(this.nextListing)
    this.nextListing = undefined
    const listing = this.read().finally(() => {
      this.listing = undefined
      if (!this.looping || this.stopped) return
      clearTimeout(this.nextListing)
      this.nextListing = setTimeout(() => {
        this.nextListing = undefined
        void this.discover(false)
      }, this.options.discoveryMs ?? DISCOVERY_MS)
      this.nextListing.unref()
    })
    this.listing = listing
    return await listing
  }

  /** One listing: the engine's devices, its capture permission while it has a physical iPhone, and its browser probe. */
  private async read(): Promise<Listed | undefined> {
    try {
      const devices = await this.ownDevices()
      if (devices == null) return undefined
      const capture = devices.some(isPhysicalIos)
        ? await this.capturePermission()
        : undefined
      const browsers = await this.browserProbe()
      return { devices, capture, browsers }
    } catch (error) {
      this.couldNotReport(error)
      return undefined
    }
  }

  /**
   * Sends a listing to the master with the relay's current `shapedOn` when
   * the report differs from the last one sent, or always with `force`.
   */
  private report(listed: Listed, force: boolean): void {
    const { devices, capture, browsers } = listed
    // A changed address read time alone is not news (reportKey).
    const text = JSON.stringify({
      devices: reportKey(devices),
      capture,
      shapedOn: this.options.shapedOn?.(),
      browsers,
    })
    if (!force && text === this.lastReport) return
    if (this.options.report(devices, capture, browsers)) this.lastReport = text
  }

  private couldNotReport(error: unknown): void {
    this.options.log(
      `testDevices: the devices could not be reported: ${(error as Error)?.message ?? String(error)}`,
    )
  }

  /**
   * The engine's browser probe, as the master keeps it. These clear it:
   * an engine without browsers (`UNSUPPORTED`, or an older one without
   * the route), and a 200 whose body has no `probe` (or `probe: null`: the
   * engine has not probed yet). These keep the last probe read, so the
   * master keeps it too: no answer, another error, a body that is not a
   * JSON object, and a `probe` that does not clean (an engine that adds a
   * state or changes a field's type).
   */
  private async browserProbe(): Promise<BrowserProbe | undefined> {
    const engine = this.options.engine()
    if (engine == null) return (this.lastBrowsers = undefined)
    try {
      const answer = await engine.admin('GET', BROWSERS_PATH)
      if (answer.status === 200) {
        const body = asObject({ probe: asOptional(asUnknown) })(
          JSON.parse(answer.body) as unknown,
        )
        if (body.probe == null) this.lastBrowsers = undefined
        else
          this.lastBrowsers =
            asMaybe(asBrowserProbe)(body.probe) ?? this.lastBrowsers
      } else if (answer.status === 404 || isUnsupported(answer.body))
        this.lastBrowsers = undefined
    } catch {
      // A failed read: the last probe stands.
    }
    return this.lastBrowsers
  }

  /**
   * `testDevices.browserCheck` (Re-check): the engine probes its browser
   * again, and its answer (the probe `checking`) is the master's; the next
   * report carries the result. That report always goes out, even when it
   * reads as the last one did (a fast probe's result reached the master
   * before its answer), so the master never stays on `checking`.
   */
  async browserCheck(): Promise<unknown> {
    const engine = this.options.engine()
    if (engine == null || engine.status().state !== 'running')
      throw new Error('This node runs no device engine')
    const answer = await engine.admin('POST', `${BROWSERS_PATH}/check`)
    let body: unknown
    try {
      body = JSON.parse(answer.body) as unknown
    } catch {
      body = undefined
    }
    if (answer.status !== 200) {
      const message = asMaybe(
        asObject({ error: asObject({ message: asString }) }),
      )(body)?.error.message
      throw new Error(
        `The engine did not check its browser: ${message ?? `status ${answer.status}`}`,
      )
    }
    this.lastReport = undefined
    return body
  }

  /**
   * The host's capture permission, read from the engine while the node has
   * a physical iPhone. When it reads `not-determined` it asks the engine to
   * prime it (the macOS prompt), and answers what that POST answers. The
   * backoff alone spaces the primes: one that ends without macOS's answer
   * (the POST fails, or the request, which the engine keeps open up to 10
   * minutes, ends back at `not-determined`) is repeated only after a delay
   * that doubles each time, counted from when the node sees it end, and the
   * repeat is said once; an answer (authorized, denied, restricted) ends the
   * backoff.
   * While the prompt waits with Screen Sharing ready and no accept started
   * or tried, it primes once more for that prompt, which starts the accept.
   * An engine without the route, or a non-Mac (`unsupported`), reports none.
   */
  private async capturePermission(): Promise<
    CapturePermissionView | undefined
  > {
    const engine = this.options.engine()
    if (engine == null) return undefined
    const read = async (
      method: 'GET' | 'POST',
    ): Promise<CapturePermissionView | undefined> => {
      try {
        const answer = await engine.admin(method, CAPTURE_PERMISSION_PATH)
        if (answer.status !== 200) return undefined
        return asMaybe(asCapturePermissionView)(
          JSON.parse(answer.body) as unknown,
        )
      } catch {
        return undefined
      }
    }
    let capture = await read('GET')
    if (capture?.state === 'not-determined') {
      const now = this.options.now?.() ?? Date.now()
      const backoff = this.capturePrime
      // The open prime has just ended without an answer: its backoff starts now.
      if (backoff != null && backoff.next == null)
        backoff.next = now + backoff.delay
      // Still backing off: a later cycle primes.
      if (backoff?.next != null && now < backoff.next) return capture
      if (backoff == null)
        this.options.log(
          `testDevices: asking macOS on this host for camera access for ${capture.app}, for its iPhone screen capture`,
        )
      else if (!backoff.repeatSaid)
        this.options.log(
          `testDevices: macOS has not answered for ${capture.app}'s camera access on this host; asking again, then at most every ${Math.round(CAPTURE_PRIME_MAX_MS / 60_000)} minutes`,
        )
      const delay =
        backoff == null
          ? CAPTURE_PRIME_BACKOFF_MS
          : Math.min(backoff.delay * 2, CAPTURE_PRIME_MAX_MS)
      const prime: { next?: number; delay: number; repeatSaid: boolean } = {
        delay,
        repeatSaid: backoff != null,
      }
      this.capturePrime = prime
      const primed = await read('POST')
      if (primed == null || primed.state === 'not-determined') {
        // The prime ended at once without an answer: a later cycle asks
        // again, after the backoff, counted from now.
        prime.next = (this.options.now?.() ?? Date.now()) + delay
        return primed ?? capture
      }
      capture = primed
    }
    // Screen Sharing turned ready while the prompt waits with no accept
    // (its credentials were saved after the request began): prime again,
    // once per prompt, so the engine accepts it.
    if (
      capture?.state === 'waiting' &&
      capture.screenSharing === 'ready' &&
      capture.accepting !== true &&
      capture.accept == null &&
      this.captureAcceptAsked !== (capture.promptedAt ?? '')
    ) {
      this.captureAcceptAsked = capture.promptedAt ?? ''
      capture = (await read('POST')) ?? capture
    }
    if (capture != null && captureDecided(capture.state))
      this.capturePrime = undefined
    if (capture == null || capture.state === 'unsupported') return undefined
    return capture
  }

  /** The seed's configuration: `--share-device` names matched to ids, every own device for `shareLocal`. */
  private resolveSeed(
    seed: TestDevicesSeed,
    own: DiscoveredDevice[],
  ): SeedDevice[] {
    if (seed.shareLocal)
      return own
        .filter((device) => device.id !== COMPUTER_DEVICE)
        .map((device) => ({ id: device.id }))
    return seed.devices.map((device) => {
      if (own.some((entry) => entry.id === device.id)) return device
      const named = own.find((entry) => entry.name === device.id)
      return named == null ? device : { ...device, id: named.id }
    })
  }

  /**
   * At the first READY with no configuration applied: the seed, as revision
   * 0. A `shareLocal` seed takes the engine's listing once it has settled:
   * two polls in a row (half a second apart, each its own discovery) that
   * list the same devices, so a device still enumerating at the first
   * listing is shared too; at the `firstListingMs` deadline the last listing
   * is taken as it is.
   */
  private async applySeed(): Promise<void> {
    const seed = readSeed(this.options.dir)
    if (seed == null) return
    let own = (await this.ownDevices()) ?? []
    if (seed.shareLocal) {
      const deadline =
        Date.now() + (this.options.firstListingMs ?? FIRST_LISTING_MS)
      const ids = (devices: DiscoveredDevice[]): string =>
        JSON.stringify(devices.map((device) => device.id))
      let settled = false
      while (!settled && Date.now() < deadline && !this.stopped) {
        await new Promise((resolve) => setTimeout(resolve, 500))
        const again = (await this.ownDevices({ fresh: true })) ?? []
        settled = own.length !== 0 && ids(again) === ids(own)
        own = again
      }
    }
    if (this.state != null) return
    const devices = this.resolveSeed(seed, own)
    const applied = await this.apply(seedConfig(seed, devices), true)
    if (applied.revision !== 0) return
    this.options.log(
      `testDevices: shared ${devices.length} device(s) from the ${seed.source === 'mason' ? 'earlier Mason node' : 'maestro-d hub'} (revision 0)`,
    )
  }

  /** Waits for the engine's first READY, up to a limit. */
  private async untilReady(ms: number): Promise<void> {
    const engine = this.options.engine()
    if (engine?.status().state === 'running' && this.state != null) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      timer.unref()
      this.readyWaiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  /**
   * `testDevices.seed`: the recorded seed and the devices it shares, the
   * same answer each time it is asked until the master has adopted it;
   * `{seed: null}` when there is none or once a push from the master
   * (revision 1 or later, which comes only after the adoption) was applied
   * and `seeded.json` written. An answer lost with its link is asked again.
   */
  async seedAnswer(): Promise<TestDevicesSeedAnswer> {
    if (existsSync(this.seededFile) || (this.state?.revision ?? 0) >= 1)
      return { seed: null }
    const seed = readSeed(this.options.dir)
    if (seed == null) return { seed: null }
    let devices: SeedDevice[]
    if (this.state?.revision === 0) devices = seedDevicesOf(this.state.devices)
    else if (!seed.shareLocal) devices = seed.devices
    else {
      await this.untilReady(30_000)
      if (this.state?.revision === 0)
        devices = seedDevicesOf(this.state.devices)
      else {
        const own = await this.ownDevices()
        if (own == null) throw new Error("The node's engine is not running yet")
        devices = this.resolveSeed(seed, own)
      }
    }
    return { seed, devices }
  }

  private get seededFile(): string {
    return path.join(this.stateDir, 'seeded.json')
  }

  /** `testDevices.endLeases`: ends every lease on the devices named; answers the lease ids ended. */
  async endLeases(devices: string[]): Promise<{ ended: string[] }> {
    const engine = this.options.engine()
    if (engine == null) throw new Error('This node runs no device engine')
    const answer = await engine.admin('GET', '/v1/leases')
    if (answer.status !== 200)
      throw new Error(
        `The engine did not list its leases (status ${answer.status})`,
      )
    const leases =
      asMaybe(
        asObject({
          leases: asArray(
            asObject({
              id: asOptional(asString),
              device: asOptional(asString),
            }),
          ),
        }),
      )(JSON.parse(answer.body) as unknown)?.leases ?? []
    const suffix = `@${engine.name}`
    const ended: string[] = []
    for (const lease of leases) {
      if (lease.id == null || lease.device == null) continue
      const local = lease.device.endsWith(suffix)
        ? lease.device.slice(0, -suffix.length)
        : lease.device
      if (!devices.includes(local)) continue
      const done = await engine.admin(
        'DELETE',
        `/v1/leases/${encodeURIComponent(lease.id)}`,
      )
      if (done.status >= 200 && done.status < 300) ended.push(lease.id)
    }
    return { ended }
  }

  /**
   * `testDevices.endHolderLeases`: has this node's engine refuse any later
   * lease under the holder sessions named, then ends every lease its own hub
   * holds for the caller under one, at most `HOLDER_ENDS` at a time, each
   * once its teardown is done. Answers the lease ids ended, how many each
   * session had, and the sessions the master is to ask for again (`owed`),
   * with why (`failed`): those with a lease that did not end, and all of them
   * when the engine did not take them. Fails when it learned nothing of the
   * leases. A node with no engine has none, and one whose engine binary is
   * missing has those its last engine left on file (`leasesOnFile`).
   */
  async endHolderLeases(
    sub: string,
    holderIds: string[],
  ): Promise<HolderLeasesEnded> {
    const engine = this.options.engine()
    if (engine == null) return { ended: [], holders: {}, owed: [], failed: [] }
    const { state } = engine.status()
    if (state === 'missing') return this.leasesOnFile(engine, sub, holderIds)
    // Before READY it may not have restored every lease: the master asks again.
    if (state !== 'running') throw new Error('The engine is not running')
    const failed: string[] = []
    const owed = new Set<string>()
    // Before the listing, so a lease granted meanwhile is in it or refused.
    // When it fails, the leases there are now still end.
    const told = await engine.admin('POST', '/v1/holders/ended', {
      body: { holder: sub, holderIds },
    })
    if (told.status !== 200) {
      failed.push(`the sessions themselves (status ${told.status})`)
      for (const id of holderIds) owed.add(id)
    }
    // The hub's own table: another hub's leases are ended by its node.
    const answer = await engine.admin('GET', '/v1/leases?scope=local')
    if (answer.status !== 200)
      throw new Error(
        `The engine did not list its leases (status ${answer.status})`,
      )
    const wanted = new Set(holderIds)
    const listing = asObject({
      leases: asOptional(
        asArray(
          asObject({
            id: asOptional(asString),
            holder: asOptional(asString),
            holderId: asOptional(asString),
          }),
        ),
      ),
    })(JSON.parse(answer.body) as unknown)
    const leases = (listing.leases ?? []).flatMap(({ id, holder, holderId }) =>
      id != null &&
      (!id.includes('@') || id.endsWith(`@${engine.name}`)) &&
      holder === sub &&
      holderId != null &&
      wanted.has(holderId)
        ? [{ id, holderId }]
        : [],
    )
    const ended: string[] = []
    const holders: Record<string, number> = {}
    const queue = leases.values()
    const work = async (): Promise<void> => {
      // The workers share one iterator, so each lease is ended once.
      for (const { id, holderId } of queue)
        try {
          const done = await engine.admin(
            'DELETE',
            `/v1/leases/${encodeURIComponent(id)}`,
            { timeoutMs: HOLDER_END_TIMEOUT_MS },
          )
          if (done.status >= 200 && done.status < 300) {
            ended.push(id)
            holders[holderId] = (holders[holderId] ?? 0) + 1
          } else if (!done.body.includes('"LEASE_EXPIRED"')) {
            // Expired or released since the listing is ended too.
            failed.push(`${id} (status ${done.status})`)
            owed.add(holderId)
          }
        } catch (error) {
          failed.push(`${id} (${(error as Error).message})`)
          owed.add(holderId)
        }
    }
    await Promise.all(Array.from({ length: HOLDER_ENDS }, work))
    return { ended, holders, owed: [...owed], failed }
  }

  /**
   * `endHolderLeases` on a node whose engine binary is missing. An engine
   * installed again restores the leases in its journal (`LeasesPath` in
   * engine/pkg/hubd/lease_state.go), so a session with an unexpired one there
   * stays owed. Every other session has none here.
   */
  private leasesOnFile(
    engine: EngineSupervisor,
    sub: string,
    holderIds: string[],
  ): HolderLeasesEnded {
    const none = { ended: [], holders: {}, owed: [], failed: [] }
    const file = path.join(engine.home, 'hub', 'leases.json')
    if (!existsSync(file)) return none
    const left = asEngineJournal(
      JSON.parse(readFileSync(file, 'utf8')),
    ).leases.filter(
      ({ holder, holderId, expiresAt }) =>
        holder === sub &&
        holderId != null &&
        holderIds.includes(holderId) &&
        Date.parse(expiresAt ?? '') > Date.now(),
    )
    return {
      ...none,
      owed: [...new Set(left.map(({ holderId }) => holderId!))],
      failed: left.map(({ id }) => `${id} (this node's engine is missing)`),
    }
  }

  /**
   * The node was removed: its secrets, the `computer.json` it wrote (by
   * the hash rule, the local one put back) and its state go, the marker
   * keeps the next pairing from seeding again, and the engine shares
   * nothing.
   */
  clear(): void {
    const home = this.home()
    if (home != null) {
      this.removeComputer(home, this.state?.computerSha256)
      mkdirSync(home, { recursive: true })
      writeAtomic(
        path.join(home, 'config.json'),
        JSON.stringify({ hubDevices: [] }) + '\n',
      )
    }
    rmSync(this.secretsDir, { recursive: true, force: true })
    rmSync(this.stateDir, { recursive: true, force: true })
    writeFileSync(removedMarker(this.options.dir), '', { mode: 0o600 })
    this.state = undefined
    this.lastReport = undefined
  }
}

/** A seed applied as revision 0: the engine's defaults, the seed's install hosts, no secret. */
export function seedConfig(
  seed: TestDevicesSeed,
  devices: SeedDevice[],
): TestDevicesConfig {
  return {
    revision: 0,
    devices: devices.map((device) => ({
      id: device.id,
      ...(device.description == null
        ? {}
        : { description: device.description }),
      ...(device.capabilities == null
        ? {}
        : { capabilities: device.capabilities }),
      ...(device.leaseMaxSeconds == null
        ? {}
        : { leaseMaxSeconds: device.leaseMaxSeconds }),
      offered: true,
    })),
    engine: { ...DEFAULT_ENGINE, installAppHosts: [...seed.installAppHosts] },
  }
}

/** The devices of a revision-0 state, as a seed answer names them. */
function seedDevicesOf(devices: PushedDevice[]): SeedDevice[] {
  return devices.map((device) => ({
    id: device.id,
    ...(device.description == null ? {} : { description: device.description }),
    ...(device.capabilities == null
      ? {}
      : { capabilities: device.capabilities }),
    ...(device.leaseMaxSeconds == null
      ? {}
      : { leaseMaxSeconds: device.leaseMaxSeconds }),
  }))
}

/**
 * What makes a report new: the devices without their address's `readAt`,
 * which a re-read that finds the same address (or a mock, at every
 * listing) moves without changing anything the master uses.
 */
export const reportKey = (devices: DiscoveredDevice[]): string =>
  JSON.stringify(
    devices.map((device) =>
      device.address == null
        ? device
        : { ...device, address: { ...device.address, readAt: undefined } },
    ),
  )

/** An object without its undefined fields, as JSON carries it. */
function definedOnly<T extends object>(value: T | undefined): T | undefined {
  if (value == null) return undefined
  return Object.fromEntries(
    Object.entries(value).filter((entry) => entry[1] !== undefined),
  ) as T
}

/** An engine's `prep`, cleaned, its fields left out when undefined at every depth. */
function cleanPrep(raw: unknown): DevicePrep | undefined {
  const prep = definedOnly(asDevicePrep(raw))
  if (prep == null) return undefined
  const needsHand = definedOnly(prep.needsHand)
  const recovery = definedOnly(prep.recovery)
  const coreDeviceReset = definedOnly(recovery?.coreDeviceReset)
  const restart = definedOnly(recovery?.restart)
  return {
    ...prep,
    ...(needsHand == null ? {} : { needsHand }),
    ...(recovery == null
      ? {}
      : {
          recovery: {
            ...recovery,
            ...(coreDeviceReset == null ? {} : { coreDeviceReset }),
            ...(restart == null ? {} : { restart }),
          },
        }),
  }
}

const asListedHold = asObject({
  holder: asOptional(asString),
  label: asOptional(asString),
  startsAt: asOptional(asString),
  expiresAt: asOptional(asString),
})

/**
 * The node's own devices in an engine's listing: no cloud device (one with
 * a `provider`), and an id that holds no `@` once a trailing
 * `@<this engine's name>` is cut (a mesh peer's device is `<id>@<peer>`).
 */
export function ownDevices(
  listed: unknown[],
  engineName: string,
): DiscoveredDevice[] {
  const suffix = `@${engineName}`
  const out: DiscoveredDevice[] = []
  for (const raw of listed) {
    if (raw == null || typeof raw !== 'object') continue
    const entry = raw as Record<string, unknown>
    if (typeof entry.id !== 'string' || entry.id === '') continue
    if (typeof entry.provider === 'string' && entry.provider !== '') continue
    // Browsers are configured by count, never shared one by one.
    if (entry.kind === 'browser') continue
    const id = entry.id.endsWith(suffix)
      ? entry.id.slice(0, -suffix.length)
      : entry.id
    if (id === '' || id.includes('@')) continue
    const text = (field: string): Record<string, string> =>
      typeof entry[field] === 'string' && entry[field] !== ''
        ? { [field]: entry[field] }
        : {}
    const lease = definedOnly(asMaybe(asListedHold)(entry.lease))
    const reservations = Array.isArray(entry.reservations)
      ? entry.reservations.flatMap((r) => {
          const hold = definedOnly(asMaybe(asListedHold)(r))
          return hold == null ? [] : [hold]
        })
      : []
    const prep = cleanPrep(entry.prep)
    const address = definedOnly(asDeviceAddress(entry.address))
    out.push({
      id,
      ...text('name'),
      ...text('platform'),
      ...text('kind'),
      ...text('model'),
      ...text('osVersion'),
      ...text('state'),
      ...(lease == null ? {} : { lease }),
      ...(reservations.length === 0 ? {} : { reservations }),
      ...(prep == null ? {} : { prep }),
      ...(address == null ? {} : { address }),
    })
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** The tools a WebDriverAgent build runs, and where; each replaceable in tests. */
export interface WdaBuildTools {
  /** `process.platform` by default: only a Mac builds. */
  platform?: NodeJS.Platform
  /** `security`, `openssl` and `plutil`. */
  run?: Command
  /**
   * `xcodebuild`: its output to `log` (rejecting with the last lines), or
   * answered for `-version`; stopped when `signal` aborts.
   */
  xcodebuild?: (
    args: string[],
    log?: string,
    signal?: AbortSignal,
  ) => Promise<string>
  /** The home whose profile folders Xcode reads: the node user's. */
  userHome?: string
  /** Removes the build's project copy (`rmSync`, recursive and forced, by default). */
  remove?: (target: string) => void
}

/**
 * The engine's own WebDriverAgent project: `<engine home>/drivers/ios/
 * WebDriverAgent`, the engine's home being its binary's real path's
 * grandparent (`GetHome()` without `MAESTRO_RUNNER_HOME`, which masond
 * never passes the engine).
 */
export function wdaProject(binary: string): string {
  let real: string
  try {
    real = realpathSync(binary)
  } catch {
    real = path.resolve(binary)
  }
  if (path.basename(path.dirname(real)) !== 'bin')
    throw new Error(
      `The engine's WebDriverAgent project was not found: ${binary} is not in a bin directory`,
    )
  return path.join(
    path.dirname(path.dirname(real)),
    'drivers',
    'ios',
    'WebDriverAgent',
  )
}

/** The engine's cache directory for a real device's build, as `wdaBuildCacheName` names it. */
export function wdaCacheName(
  osVersion: string,
  team: string,
  bundleId: string,
): string {
  return `device-ios${osVersion}-team${team}-bundle${bundleId}`
}

/** `xcodebuild -version`'s major version, as the engine's `parseXcodeMajor`; 0 when unreadable. */
export function parseXcodeMajor(out: string): number {
  for (const line of out.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('Xcode ')) continue
    const major = Number(trimmed.slice(6).split('.')[0]!.trim())
    return Number.isInteger(major) ? major : 0
  }
  return 0
}

/** The oldest iOS Xcode 27 builds for (the engine's `wdaMinDeploymentTarget`). */
export const WDA_MIN_DEPLOYMENT_TARGET = '15.0'

/**
 * `xcodebuild build-for-testing` for one iOS version, as the engine's
 * `buildArguments` without `-allowProvisioningUpdates` or any signing
 * setting (the project copy is signed per target), and the keychain the
 * identity is in.
 */
export function wdaBuildArguments(input: {
  project: string
  udid: string
  derivedData: string
  keychain: string
  xcodeMajor: number
}): string[] {
  return [
    'build-for-testing',
    '-project',
    input.project,
    '-scheme',
    'WebDriverAgentRunner',
    '-destination',
    `platform=iOS,id=${input.udid}`,
    '-derivedDataPath',
    input.derivedData,
    `OTHER_CODE_SIGN_FLAGS=--keychain ${input.keychain}`,
    'COMPILER_INDEX_STORE_ENABLE=NO',
    ...(input.xcodeMajor >= 27
      ? [`IPHONEOS_DEPLOYMENT_TARGET=${WDA_MIN_DEPLOYMENT_TARGET}`]
      : []),
  ]
}

/** The `.xctestrun` the engine's `findXctestrun` finds in a build's DerivedData, if any. */
export function findXctestrun(derivedData: string): string | undefined {
  const products = path.join(derivedData, 'Build', 'Products')
  let names: string[]
  try {
    names = readdirSync(products)
  } catch {
    return undefined
  }
  const found = names.filter((name) => name.endsWith('.xctestrun')).sort()[0]
  return found == null ? undefined : path.join(products, found)
}

// A parsed project.pbxproj, read field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Pbxproj = { objects: Record<string, any> }

/**
 * Signs WebDriverAgent's targets in a parsed `project.pbxproj`: the
 * runner with the team, the development identity, the profile and the
 * bundle id; the framework with the team and identity and no profile
 * (Xcode refuses a profile on a framework, which is why a command-line
 * setting, reaching every target, cannot do this). Answers the targets it
 * signed.
 */
export function signWdaTargets(
  project: Pbxproj,
  signing: { team: string; bundleId: string; profileName: string },
): string[] {
  const signed: string[] = []
  for (const target of Object.values(project.objects)) {
    if (target?.isa !== 'PBXNativeTarget') continue
    const runner = target.name === 'WebDriverAgentRunner'
    if (!runner && target.name !== 'WebDriverAgentLib') continue
    const list = project.objects[target.buildConfigurationList]
    for (const id of (list?.buildConfigurations ?? []) as string[]) {
      const configuration = project.objects[id]
      if (configuration == null) continue
      const settings = (configuration.buildSettings ??= {}) as Record<
        string,
        unknown
      >
      // An SDK-conditional identity or profile would win over these.
      for (const key of Object.keys(settings))
        if (
          /^(CODE_SIGN_IDENTITY|DEVELOPMENT_TEAM|PROVISIONING_PROFILE(_SPECIFIER)?|CODE_SIGN_STYLE)\[/.test(
            key,
          )
        )
          delete settings[key]
      settings.CODE_SIGN_STYLE = 'Manual'
      settings.DEVELOPMENT_TEAM = signing.team
      settings.CODE_SIGN_IDENTITY = 'Apple Development'
      delete settings.PROVISIONING_PROFILE
      if (runner) {
        settings.PROVISIONING_PROFILE_SPECIFIER = signing.profileName
        settings.PRODUCT_BUNDLE_IDENTIFIER = signing.bundleId
      } else delete settings.PROVISIONING_PROFILE_SPECIFIER
    }
    signed.push(target.name as string)
  }
  if (!signed.includes('WebDriverAgentRunner'))
    throw new Error(
      'The WebDriverAgent project has no WebDriverAgentRunner target',
    )
  return signed.sort()
}

/**
 * Signs the project copy: `plutil -convert json`, the targets signed,
 * then `plutil -convert xml1`, which Xcode reads.
 */
export async function signWdaProject(
  copy: string,
  signing: { team: string; bundleId: string; profileName: string },
  run: Command,
): Promise<void> {
  const file = path.join(copy, 'WebDriverAgent.xcodeproj', 'project.pbxproj')
  await run('/usr/bin/plutil', ['-convert', 'json', file])
  const project = JSON.parse(readFileSync(file, 'utf8')) as Pbxproj
  signWdaTargets(project, signing)
  writeFileSync(file, JSON.stringify(project))
  await run('/usr/bin/plutil', ['-convert', 'xml1', file])
}

/** The last lines of a log file. */
function tail(file: string, lines: number): string {
  try {
    return readFileSync(file, 'utf8')
      .trimEnd()
      .split('\n')
      .slice(-lines)
      .join('\n')
  } catch {
    return ''
  }
}

/**
 * Runs `xcodebuild`: with a log, its output goes there and a failure carries
 * its last lines. An abort of `signal` stops it.
 */
export async function runXcodebuild(
  args: string[],
  log?: string,
  signal?: AbortSignal,
): Promise<string> {
  if (log == null)
    return await new Promise((resolve, reject) => {
      execFile(
        'xcodebuild',
        args,
        {
          encoding: 'utf8',
          maxBuffer: 4 * 1024 * 1024,
          ...(signal == null ? {} : { signal }),
        },
        (error, stdout) => {
          if (error != null) reject(error)
          else resolve(stdout)
        },
      )
    })
  const fd = openSync(log, 'w', 0o600)
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('xcodebuild', args, {
        stdio: ['ignore', fd, fd],
      })
      // A stop ends xcodebuild and waits for it to exit, so the build's
      // cleanup never runs under a compile still using the keychain.
      let kill: NodeJS.Timeout | undefined
      const stop = (): void => {
        child.kill('SIGTERM')
        kill = setTimeout(() => child.kill('SIGKILL'), 10_000)
      }
      if (signal?.aborted === true) stop()
      else signal?.addEventListener('abort', stop, { once: true })
      child.on('error', reject)
      child.on('exit', (code, exitSignal) => {
        clearTimeout(kill)
        signal?.removeEventListener('abort', stop)
        if (code === 0 && signal?.aborted !== true) resolve()
        else if (signal?.aborted === true) reject(signal.reason as Error)
        else
          reject(
            new Error(
              `xcodebuild failed (${exitSignal ?? `exit ${String(code)}`}):\n${tail(log, 20)}`,
            ),
          )
      })
    })
  } finally {
    closeSync(fd)
  }
  return ''
}

/** Removes a folder and everything in it. */
function removeTree(target: string): void {
  rmSync(target, { recursive: true, force: true })
}

/** A WebDriverAgent build's record of what it installed, in its scratch folder. */
const WDA_RECORD = 'mason-wda.json'

/**
 * Records the profiles a WebDriverAgent build installed (its keychain is at
 * `stageKeychainPath(scratch, 'wda')`), so a node restarted mid-build removes
 * them.
 */
function writeWdaRecord(scratch: string, profiles: string[]): void {
  writeAtomic(path.join(scratch, WDA_RECORD), JSON.stringify({ profiles }))
}

/** What an interrupted build recorded: no profiles when it recorded nothing. */
function readWdaRecord(scratch: string): { profiles: string[] } {
  const text = readText(path.join(scratch, WDA_RECORD))
  if (text == null) return { profiles: [] }
  try {
    const record = asObject({ profiles: asArray(asString) })(JSON.parse(text))
    // Only provisioning profiles, as `installProfiles` writes them.
    return {
      profiles: record.profiles.filter((file) =>
        /\.(mobileprovision|provisionprofile)$/.test(file),
      ),
    }
  } catch {
    return { profiles: [] }
  }
}

/** Whether an engine's error body is `UNSUPPORTED` (no browser pool). */
function isUnsupported(body: string): boolean {
  try {
    return (
      asMaybe(asObject({ error: asObject({ code: asString }) }))(
        JSON.parse(body) as unknown,
      )?.error.code === 'UNSUPPORTED'
    )
  } catch {
    return false
  }
}
