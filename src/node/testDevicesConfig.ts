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
  asValue,
} from 'cleaners'
import type { MethodTable } from '../link/link.js'
import {
  ADB_SOURCE_NAMES,
  type AdbStatus,
  COMPUTER_DEVICE,
  type DeviceShaping,
  type DiscoveredDevice,
  type PushedDevice,
  type PushedEngine,
  type SeedDevice,
  type TestDevicesConfig,
  type TestDevicesSeed,
  type TestDevicesSeedAnswer,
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
  type Command,
} from '../worker/apple/keychain.js'
import { installProfiles, removeProfiles } from '../worker/apple/profiles.js'
import { platformOs } from '../worker/baseInventory.js'
import { withToolsDir } from '../worker/tools/lock.js'
import type { InstallContext, ToolSources } from '../worker/tools/common.js'
import {
  install as installTool,
  installedTools,
  type InstallRequest,
} from '../worker/tools/index.js'
import {
  adbPort,
  type AdbRun,
  foreignServer,
  LoginShellAdb,
  noAdbError,
  resolveAdb,
  resolveLocalAdb,
  type ResolvedAdb,
  restartServer,
  runProgram,
} from './adb.js'
import type { EngineSupervisor } from './engine.js'
import {
  isDirectory,
  readSeed,
  removedMarker,
  testDevicesDir,
} from './testDevicesSeed.js'
import {
  chooseXcode,
  installedXcodes,
  type InstalledXcode,
} from './xcodeChoice.js'

/** How often the node reads its engine's devices for its discovery report. */
export const DISCOVERY_MS = 5000
/** How long a READY waits for the engine's first devices, for a node that shared every local one. */
export const FIRST_LISTING_MS = 15_000
/**
 * How often the node reports its devices even when nothing changed, so the
 * master's last-seen time of a device still listed stays within the hour.
 */
export const REPORT_REFRESH_MS = 20 * 60_000
/** How often the discovery poll looks again for a foreign adb server. */
export const FOREIGN_CHECK_MS = 60_000
/** How long `testDevices.restartAdb` may take: inside the link's 60 s request timeout. */
export const RESTART_ADB_MS = 50_000
/** The least time left for an adb restart to start: one `kill-server` and `start-server`. */
export const RESTART_ADB_STEP_MS = 10_000

/** Where a node looks for adb, and what installs platform-tools; each replaceable in tests. */
export interface AdbTools {
  /** masond's environment: `ANDROID_HOME`, `PATH`, `SHELL`, `ANDROID_ADB_SERVER_PORT`. */
  env: NodeJS.ProcessEnv
  /** The node's tools directory: `<data>/worker/tools` on a co-worker, else `<data>/tools`. */
  toolsDir: string
  sources: ToolSources
  /** `lsof`, `adb kill-server`, `adb start-server` and the login shell. */
  run?: AdbRun
  /** The login shell's adb, in place of asking `$SHELL` once. */
  loginShell?: () => Promise<string | undefined>
  /** The tools installer (`install` of `src/worker/tools`). */
  install?: (
    request: InstallRequest,
    context: InstallContext,
  ) => Promise<string>
  /** `FOREIGN_CHECK_MS`. */
  foreignCheckMs?: number
}

/** The engine settings a node applies when no push has come: the engine's own defaults. */
const DEFAULT_ENGINE: PushedEngine = {
  leaseMaxSeconds: 8 * 3600,
  reservationLeadSeconds: 24 * 3600,
  installAppHosts: [],
}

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
    nodeType: asOptional(asString),
    android: asOptional(
      asObject({ nodeType: asString, licencesAccepted: asValue(true) }),
    ),
  }),
  adbPath: asOptional(asString),
  secrets: asOptional(
    asObject({
      screen: asOptional(
        asObject({
          vncPassword: asString,
          macosPassword: asString,
          macosUser: asOptional(asString),
        }),
      ),
      shaping: asOptional(asUnknown),
      ai: asOptional(
        asObject({
          jev: asOptional(asString),
          anthropic: asOptional(asString),
        }),
      ),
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
  /** When the last report went. */
  private lastReportAt = 0
  /** The engine's last listing was not JSON: said once, until one is read. */
  private listingUnreadable = false
  private poll: NodeJS.Timeout | undefined
  private stopped = false
  private applying: Promise<unknown> = Promise.resolve()
  private readyWaiters: Array<() => void> = []
  private wdaRunning: Promise<void> | undefined
  /** The `buildId` of the WebDriverAgent build that runs, named in a refusal. */
  private wdaRunningId: string | undefined
  /** A new Xcode for the engine, waiting for a listing with no lease. */
  private pendingDeveloperDir: string | undefined
  /** A new adb directory first on the engine's `PATH` (or none), waiting for a listing with no lease. */
  private pendingPathPrefix: { dir: string | undefined } | undefined
  /** The adb the engine uses, as the discovery report says it. */
  private adbStatus: AdbStatus | undefined
  /** adb is resolved one time after another. */
  private adbRefreshing: Promise<void> = Promise.resolve()
  /** platform-tools is installed at most once per start and per licences and JDKs. */
  private adbInstallTried = false
  /** The licences' node type and the JDKs that install ran with. */
  private adbInstallInputs: string | undefined
  /** Why that install failed, said until its licences or JDKs change or masond starts again. */
  private adbInstallError: string | undefined
  /** platform-tools is being installed: an adb restart is refused meanwhile. */
  private adbInstalling = false
  /** adb restarts waiting their turn, told when an install starts. */
  private readonly adbInstallWatchers = new Set<() => void>()
  /** The foreign adb servers already logged, by pid. */
  private readonly foreignLogged = new Set<number>()
  private lastForeignCheck = 0
  private lastNoneCheck = 0
  private shellAdb: LoginShellAdb | undefined
  constructor(
    private readonly options: {
      /** The node's data directory. */
      dir: string
      engine: () => EngineSupervisor | undefined
      /** Sends a discovery report to the master; false while it cannot (the link is down). */
      report: (devices: DiscoveredDevice[], adb?: AdbStatus) => boolean
      log: (line: string) => void
      discoveryMs?: number
      firstListingMs?: number
      /** `REPORT_REFRESH_MS`. */
      reportRefreshMs?: number
      /** Sends `testDevices.wdaBuilt` to the master; false while it cannot. */
      built?: (event: WdaBuilt) => boolean
      /** The tools the WebDriverAgent build runs, and where. */
      wda?: WdaBuildTools
      /** How long a build waits for a starting or restarting engine's devices (30 s). */
      engineWaitMs?: number
      /**
       * Where the node looks for adb and installs platform-tools. Without
       * it the engine gets only the adb path setting's directory.
       */
      adb?: AdbTools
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
  /** `<data>/test-devices/xcode.json`: the Xcode the last WebDriverAgent build chose. */
  private get xcodePath(): string {
    return path.join(this.stateDir, 'xcode.json')
  }
  private home(): string | undefined {
    return this.options.engine()?.home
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
        'testDevices.seed': async () => await this.seedAnswer(),
        'testDevices.wdaBuild': async (params) => await this.wdaBuild(params),
        'testDevices.restartAdb': async () => await this.restartAdb(),
      },
      events: {},
      streams: {},
    }
  }

  /**
   * At masond's start, before the engine is spawned: the Xcode the last
   * WebDriverAgent build chose is its `DEVELOPER_DIR` while it is still
   * there, the adb's directory goes first on its `PATH` (found without the
   * login shell; one the login shell finds restarts it), and `config.json`
   * is rewritten from `state.json` when they differ (a local edit does not
   * stick).
   */
  start(): void {
    const engine = this.options.engine()
    if (engine == null) return
    // An Xcode removed or renamed since: the engine keeps masond's own
    // until the next build chooses again.
    const xcode = this.savedXcode()
    if (xcode != null) {
      const exists = this.options.wda?.developerDirExists ?? isDirectory
      if (exists(xcode.developerDir))
        engine.setDeveloperDir(xcode.developerDir, false)
      else
        this.options.log(
          `WebDriverAgent: the saved Xcode ${xcode.developerDir} is gone; the engine runs with masond's own until the next build chooses again`,
        )
    }
    const tools = this.options.adb
    if (tools != null) {
      engine.setPathPrefix(
        this.adbPrefix(
          resolveLocalAdb({
            setting: this.state?.adbPath,
            dataDir: this.options.dir,
            env: tools.env,
          }),
        ),
        false,
      )
      void this.refreshAdb()
    } else if (this.state != null)
      engine.setPathPrefix(adbDirectory(this.state.adbPath), false)
    if (this.state == null) return
    this.rewriteConfig()
  }

  /** The adb the engine uses, as the last resolution found it. */
  get adb(): AdbStatus | undefined {
    return this.adbStatus
  }

  /** Waits for the adb resolution that runs, if one does. */
  async adbSettled(): Promise<void> {
    await this.adbRefreshing
  }

  /**
   * The directory an adb puts first on the engine's `PATH`: the setting's
   * as given, none for the adb masond's own `PATH` already finds, else
   * the adb's own directory.
   */
  private adbPrefix(resolved: ResolvedAdb | undefined): string | undefined {
    if (resolved?.path == null) return undefined
    if (resolved.source === 'setting')
      return adbDirectory(this.state?.adbPath ?? resolved.path)
    if (resolved.source === 'masond-path') return undefined
    return path.dirname(resolved.path)
  }

  private get adbRun(): AdbRun {
    return this.options.adb?.run ?? runProgram
  }

  /** Resolves adb again, one resolution at a time. */
  private async refreshAdb(): Promise<void> {
    const run = async (): Promise<void> => {
      await this.refreshAdbNow()
    }
    const next = this.adbRefreshing.then(run, run)
    this.adbRefreshing = next
    await next
  }

  /**
   * adb by every rule; with none, platform-tools installed into the
   * node's own SDK when its type's licences are accepted and a JDK is
   * installed, then resolved again: once per start, and again only when
   * the licences or the JDKs changed since (a failure is said until
   * then, and the current reasons after). The engine gets its
   * directory (a restart only when it changed, held while it lists a
   * lease); the status names the adb and its source, or why there is
   * none, and a foreign adb server.
   */
  private async refreshAdbNow(): Promise<void> {
    const tools = this.options.adb
    const engine = this.options.engine()
    if (tools == null || engine == null || this.stopped) return
    try {
      let resolved = await this.resolveAdbNow(tools)
      const android = this.state?.engine.android
      const javas = installedTools(tools.toolsDir).java
      const java = javas.length > 0
      const inputs = JSON.stringify([android?.nodeType ?? null, javas])
      if (this.adbInstallTried && this.adbInstallInputs !== inputs) {
        this.adbInstallTried = false
        this.adbInstallInputs = undefined
        this.adbInstallError = undefined
      }
      if (
        resolved.source === 'none' &&
        android != null &&
        java &&
        !this.adbInstallTried
      ) {
        this.adbInstallTried = true
        this.adbInstallInputs = inputs
        try {
          await this.installPlatformTools(tools, android.nodeType)
          resolved = await this.resolveAdbNow(tools)
        } catch (error) {
          this.adbInstallError = (error as Error)?.message ?? String(error)
          this.options.log(
            `adb: installing Android platform-tools failed: ${this.adbInstallError}`,
          )
        }
      }
      if (this.stopped) return
      await this.usePathPrefix(this.adbPrefix(resolved))
      const status: AdbStatus = {
        ...(resolved.path == null ? {} : { path: resolved.path }),
        source: resolved.source,
      }
      if (resolved.error != null) status.error = resolved.error
      else if (resolved.path == null)
        status.error = noAdbError({
          licencesAccepted: android != null,
          nodeType: this.state?.engine.nodeType ?? android?.nodeType,
          java,
          installError: this.adbInstallError,
        })
      else {
        const foreign = await this.checkForeign(resolved.path)
        if (foreign != null) status.foreignServer = foreign
      }
      const before = this.adbStatus
      this.adbStatus = status
      if (
        before?.path !== status.path ||
        before?.source !== status.source ||
        before?.error !== status.error
      )
        this.options.log(
          status.path == null || status.error != null
            ? `adb: ${status.error ?? ''}`
            : `adb: using ${status.path} (${ADB_SOURCE_NAMES[status.source as keyof typeof ADB_SOURCE_NAMES]})`,
        )
      await this.discover(false)
    } catch (error) {
      this.options.log(
        `adb: could not resolve adb: ${(error as Error)?.message ?? String(error)}`,
      )
    }
  }

  private async resolveAdbNow(tools: AdbTools): Promise<ResolvedAdb> {
    return await resolveAdb({
      setting: this.state?.adbPath,
      dataDir: this.options.dir,
      env: tools.env,
      loginShell:
        tools.loginShell ??
        (async (): Promise<string | undefined> => {
          this.shellAdb ??= new LoginShellAdb(tools.env, this.adbRun)
          return await this.shellAdb.lookup()
        }),
    })
  }

  /**
   * `install` of the `android` tool's `platform-tools` into the node's
   * tools directory, while it holds that directory: a worker's own
   * installs into it wait, and it waits for theirs.
   */
  private async installPlatformTools(
    tools: AdbTools,
    nodeType: string,
  ): Promise<void> {
    this.adbInstalling = true
    for (const watcher of [...this.adbInstallWatchers]) watcher()
    try {
      await withToolsDir(tools.toolsDir, async () => {
        this.options.log(
          `adb: installing Android platform-tools into ${tools.toolsDir} for node type ${nodeType}`,
        )
        const request: InstallRequest = {
          tool: 'android',
          packages: ['platform-tools'],
          nodeType,
          acceptLicences: true,
        }
        await (tools.install ?? installTool)(request, {
          toolsDir: tools.toolsDir,
          sources: tools.sources,
          os: platformOs(),
          arch: process.arch === 'arm64' ? 'arm64' : 'x64',
          // The commands and the end, not the licences' text or the progress.
          log: (text): void => {
            for (const line of text.split('\n'))
              if (line.startsWith('$ ') || line.startsWith('Installed '))
                this.options.log(`adb: ${line}`)
          },
        })
      })
    } finally {
      this.adbInstalling = false
    }
  }

  /** The foreign adb server, if any; each one's pid logged once. */
  private async checkForeign(adb: string): Promise<AdbStatus['foreignServer']> {
    const tools = this.options.adb
    if (tools == null) return undefined
    this.lastForeignCheck = Date.now()
    const port = adbPort(tools.env)
    const foreign = await foreignServer(adb, this.adbRun, port)
    if (foreign != null && !this.foreignLogged.has(foreign.pid)) {
      this.foreignLogged.add(foreign.pid)
      this.options.log(
        `adb: the adb server on port ${port} is ${foreign.path} (pid ${foreign.pid}), not this node's ${adb}; newly plugged-in phones may not be found`,
      )
    }
    return foreign
  }

  /**
   * `testDevices.restartAdb`: `adb kill-server` and `adb start-server`
   * with the node's own adb, so the server on the adb port is this
   * node's; answers the adb status after it. It runs in turn with adb's
   * resolutions, so none of them overwrites its status, all within
   * `RESTART_ADB_MS` (inside the link's request timeout): refused at once
   * while platform-tools installs or when an install starts before its
   * turn, and when its turn leaves less than `RESTART_ADB_STEP_MS`.
   */
  async restartAdb(): Promise<AdbStatus> {
    const installing = (): Error =>
      new Error(
        `${this.nodeLabel()} is installing Android platform-tools; restart its adb server once that is done`,
      )
    if (this.adbInstalling) throw installing()
    const deadline = Date.now() + RESTART_ADB_MS
    return await new Promise<AdbStatus>((resolve, reject) => {
      let waiting = true
      const stopWaiting = (): void => {
        waiting = false
        clearTimeout(timer)
        this.adbInstallWatchers.delete(onInstall)
      }
      const giveUp = (error: Error): void => {
        if (!waiting) return
        stopWaiting()
        reject(error)
      }
      const onInstall = (): void => {
        giveUp(installing())
      }
      this.adbInstallWatchers.add(onInstall)
      const timer = setTimeout(() => {
        giveUp(
          new Error(
            `${this.nodeLabel()} was busy resolving its adb; restart its adb server again`,
          ),
        )
      }, RESTART_ADB_MS - RESTART_ADB_STEP_MS)
      const run = async (): Promise<void> => {
        if (!waiting) return
        stopWaiting()
        try {
          resolve(await this.restartAdbNow(deadline))
        } catch (error) {
          reject(error as Error)
        }
      }
      this.adbRefreshing = this.adbRefreshing.then(run, run)
    })
  }

  private async restartAdbNow(deadline: number): Promise<AdbStatus> {
    const tools = this.options.adb
    const status = this.adbStatus
    const adb = status?.path
    if (tools == null || status == null || adb == null || status.error != null)
      throw new Error(
        `${this.nodeLabel()} has no adb to restart its server with`,
      )
    await restartServer(adb, this.adbRun, tools.env, deadline)
    this.options.log(
      `adb: restarted the adb server on port ${adbPort(tools.env)} with ${adb}`,
    )
    const foreign = await this.checkForeign(adb)
    // No resolution runs meanwhile: this status stands until the next one.
    const after = withForeign(status, foreign)
    this.adbStatus = after
    await this.discover(true)
    return after
  }

  stop(): void {
    this.stopped = true
    clearInterval(this.poll)
    this.poll = undefined
    for (const wake of this.readyWaiters) wake()
    this.readyWaiters = []
  }

  /**
   * The engine said READY: a node that has applied nothing yet applies its
   * seed as revision 0; the configuration is checked against `state.json`;
   * the engine's devices are reported, and then every few seconds.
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
      await this.discover(false)
      if (this.poll == null && !this.stopped) {
        this.poll = setInterval(() => {
          void this.discover(false)
        }, this.options.discoveryMs ?? DISCOVERY_MS)
        this.poll.unref()
      }
    })()
  }

  /** The link came up: the last report goes again. */
  linkUp(): void {
    void this.discover(true)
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
          ...(device.shaping == null ? {} : { trafficShaping: device.shaping }),
          ...(device.leaseMaxSeconds == null
            ? {}
            : { leaseMax: seconds(device.leaseMaxSeconds) }),
        })),
      engine: {
        leaseMax: seconds(state.engine.leaseMaxSeconds),
        reservationLead: seconds(state.engine.reservationLeadSeconds),
        ...(state.engine.wda == null ? {} : { wda: state.engine.wda }),
      },
    }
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
    const shaping =
      secrets.shaping != null &&
      typeof secrets.shaping === 'object' &&
      Object.keys(secrets.shaping).length > 0
        ? (secrets.shaping as Record<string, string>)
        : undefined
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
    const secretFiles = {
      shaping: secretFile(
        'shaping.json',
        shaping == null ? undefined : JSON.stringify(shaping),
      ),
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
      devices: config.devices.map((device) => ({
        ...device,
        offered: device.offered !== false,
      })),
      engine: {
        ...config.engine,
        installAppHosts: config.engine.installAppHosts ?? [],
      },
      ...(config.adbPath == null ? {} : { adbPath: config.adbPath }),
      secretFiles,
      ...(computerSha256 == null ? {} : { computerSha256 }),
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
    // adb is resolved again (a new setting, licences accepted for the
    // node's type); a new directory restarts the engine once with it
    // first on PATH.
    if (this.options.adb != null) void this.refreshAdb()
    else if (adbDirectory(previous?.adbPath) !== adbDirectory(state.adbPath))
      engine.setPathPrefix(adbDirectory(state.adbPath), true)
    if (warning != null) this.options.log(`testDevices: ${warning}`)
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
    for (const device of (await this.settledDevices()) ?? [])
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
    // The build's end can never reject into the void: its cleanups are
    // guarded, and whatever else throws is logged here.
    const run = this.buildWda(request, project, engine.home, [...versions])
      .catch((error: unknown) => {
        this.options.log(
          `WebDriverAgent: the build ${request.buildId} ended with an error: ${(error as Error)?.message ?? String(error)}`,
        )
      })
      .finally(() => {
        this.wdaRunning = undefined
        this.wdaRunningId = undefined
      })
    this.wdaRunning = run
    this.wdaRunningId = request.buildId
    return { buildId: request.buildId, started: true }
  }

  /**
   * The engine's devices; while the engine cannot list them yet (it is
   * starting, or restarting as it does with a new Xcode just after a
   * build), its listing once it can, up to `engineWaitMs`.
   */
  private async settledDevices(): Promise<DiscoveredDevice[] | undefined> {
    const deadline = Date.now() + (this.options.engineWaitMs ?? 30_000)
    for (;;) {
      const devices = await this.ownDevices()
      if (devices != null) return devices
      const state = this.options.engine()?.status().state
      if (
        (state !== 'starting' &&
          state !== 'restarting' &&
          state !== 'running') ||
        Date.now() >= deadline ||
        this.stopped
      )
        return undefined
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  /** Waits for a WebDriverAgent build that is running, if one is. */
  async wdaIdle(): Promise<void> {
    await this.wdaRunning
  }

  /** `xcode.json`'s choice, if it reads as one. */
  private savedXcode(): { developerDir: string } | undefined {
    const text = readText(this.xcodePath)
    if (text == null) return undefined
    try {
      const saved = JSON.parse(text) as { developerDir?: unknown }
      return typeof saved.developerDir === 'string' && saved.developerDir !== ''
        ? { developerDir: saved.developerDir }
        : undefined
    } catch {
      return undefined
    }
  }

  /**
   * The engine runs with the Xcode a build chose: saved in `xcode.json`
   * for masond's next start, and applied now with a restart when the
   * engine's listing, read again now (a lease may have been granted while
   * the build ran), shows no lease, else at the first discovery poll that
   * shows none. `xcode-select` is never switched.
   */
  private async useXcode(xcode: InstalledXcode): Promise<void> {
    const engine = this.options.engine()
    if (engine == null) return
    const saved = this.savedXcode()
    if (saved?.developerDir !== xcode.developerDir) {
      mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
      writeAtomic(
        this.xcodePath,
        JSON.stringify({
          name: xcode.name,
          path: xcode.path,
          sdk: xcode.sdk,
          developerDir: xcode.developerDir,
          at: Date.now(),
        }) + '\n',
      )
    }
    if (engine.xcodeDeveloperDir === xcode.developerDir) {
      this.pendingDeveloperDir = undefined
      return
    }
    this.pendingDeveloperDir = xcode.developerDir
    const listing = await this.ownDevices()
    this.applyHeld(listing)
  }

  /**
   * The engine runs with this adb directory first on its `PATH`: set for
   * its next start when it is not running, else applied with a restart
   * when the engine's listing shows no lease, else at the first discovery
   * poll that shows none (platform-tools installed, or an adb found, while
   * a phone is leased does not end that lease's session).
   */
  private async usePathPrefix(dir: string | undefined): Promise<void> {
    const engine = this.options.engine()
    if (engine == null) return
    if (engine.pathFirst === dir) {
      this.pendingPathPrefix = undefined
      return
    }
    if (engine.status().state !== 'running') {
      this.pendingPathPrefix = undefined
      engine.setPathPrefix(dir, true)
      return
    }
    this.pendingPathPrefix = { dir }
    const listing = await this.ownDevices()
    this.applyHeld(listing)
  }

  /**
   * Applies a waiting Xcode choice and adb directory when this listing
   * shows no lease, with one restart for both.
   */
  private applyHeld(listing: DiscoveredDevice[] | undefined): void {
    const dir = this.pendingDeveloperDir
    const prefix = this.pendingPathPrefix
    const engine = this.options.engine()
    if (dir == null && prefix == null) return
    if (engine == null || listing == null || this.stopped) return
    if (listing.some((device) => device.lease != null)) return
    this.pendingDeveloperDir = undefined
    this.pendingPathPrefix = undefined
    const xcodeChanges = dir != null && dir !== engine.xcodeDeveloperDir
    if (prefix != null) engine.setPathPrefix(prefix.dir, !xcodeChanges)
    if (dir != null) engine.setDeveloperDir(dir, true)
  }

  private async buildWda(
    request: WdaBuildRequest,
    project: string,
    engineHome: string,
    versions: Array<[string, string]>,
  ): Promise<void> {
    const tools = this.options.wda ?? {}
    const run = tools.run ?? runCommand
    const xcodebuild = tools.xcodebuild ?? runXcodebuild
    const xcodes =
      tools.xcodes ??
      (async (): Promise<InstalledXcode[]> => await installedXcodes())
    const remove =
      tools.remove ??
      ((target: string): void => {
        rmSync(target, { recursive: true, force: true })
      })
    const log = this.options.log
    const scratchRoot = path.join(this.options.dir, 'tmp')
    mkdirSync(scratchRoot, { recursive: true, mode: 0o700 })
    const scratch = mkdtempSync(path.join(scratchRoot, 'wda-'))
    let keychain: string | undefined
    let profiles: string[] = []
    let event: WdaBuilt
    let chosen: InstalledXcode | undefined
    try {
      // The newest Xcode whose iPhoneOS SDK covers every shared iPhone's
      // iOS; with none, the build ends here with which Xcode each needs.
      const iosVersions = versions.map(([osVersion]) => osVersion)
      const choice = chooseXcode(await xcodes(), iosVersions, this.nodeLabel())
      if ('needs' in choice) throw new Error(choice.message)
      chosen = choice.xcode
      const env = { ...process.env, DEVELOPER_DIR: chosen.developerDir }
      log(
        `WebDriverAgent: building with ${chosen.name} (${chosen.path}, iPhoneOS SDK ${chosen.sdk}) for iOS ${iosVersions.join(', ')}`,
      )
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
      await createStageKeychain(
        keychainPath,
        {
          certificate: request.certificate,
          privateKey: request.privateKey,
          sha1: request.sha1,
        },
        run,
      )
      keychain = keychainPath
      // The key is in the keychain now; this process forgets it.
      request.privateKey = ''
      profiles = installProfiles(
        { profiles: [request.profile], platform: 'ios' },
        tools.userHome ?? homedir(),
      )
      log(
        `WebDriverAgent: building in the keychain ${keychainPath}, with the profile ${request.profile.name}`,
      )
      const xcodeMajor = parseXcodeMajor(
        await xcodebuild(['-version'], undefined, env).catch(() => ''),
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
          env,
        )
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
      event = {
        buildId: request.buildId,
        builds,
        xcode: chosen.name,
        at: Date.now(),
      }
    } catch (error) {
      event = {
        buildId: request.buildId,
        error: (error as Error)?.message ?? String(error),
        ...(chosen == null ? {} : { xcode: chosen.name }),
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
    // The engine runs WebDriverAgent with the Xcode that built it: a build
    // that failed leaves the engine, and `xcode.json`, with the one before.
    if (chosen != null && event.builds != null && event.error == null)
      try {
        await this.useXcode(chosen)
      } catch (error) {
        log(
          `WebDriverAgent: could not save the Xcode choice: ${(error as Error)?.message ?? String(error)}`,
        )
      }
    if (this.options.built?.(event) !== true)
      log('WebDriverAgent: the master is away; it did not hear the build end')
  }

  /** The engine's own devices (no cloud device, no mesh peer's), as the master is told of them. */
  async ownDevices(): Promise<DiscoveredDevice[] | undefined> {
    const engine = this.options.engine()
    if (engine == null || engine.status().state !== 'running') return undefined
    let body: string
    try {
      const answer = await engine.admin('GET', '/v1/devices')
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
   * Reports the engine's devices when they changed, and at least every
   * `REPORT_REFRESH_MS` (or always, at link up).
   * Never rejects: its callers do not wait for it.
   */
  private async discover(force: boolean): Promise<void> {
    if (this.stopped) return
    try {
      const devices = await this.ownDevices()
      if (devices == null) return
      this.applyHeld(devices)
      // A foreign adb server is looked for again now and then.
      const adb = this.adbStatus
      if (
        adb?.path != null &&
        adb.error == null &&
        Date.now() - this.lastForeignCheck >=
          (this.options.adb?.foreignCheckMs ?? FOREIGN_CHECK_MS)
      ) {
        const foreign = await this.checkForeign(adb.path)
        if (this.adbStatus === adb) this.adbStatus = withForeign(adb, foreign)
      }
      // No adb, or a setting that names none: looked for again now and
      // then, so an adb put in place by hand, or a JDK installed since (a
      // stage's tools.java, the node type's software), which lets the node
      // install platform-tools, is found without waiting for a push.
      const tools = this.options.adb
      if (
        tools != null &&
        (adb?.source === 'none' || adb?.error != null) &&
        Date.now() - this.lastNoneCheck >=
          (tools.foreignCheckMs ?? FOREIGN_CHECK_MS)
      ) {
        this.lastNoneCheck = Date.now()
        void this.refreshAdb()
      }
      const text = JSON.stringify({ devices, adb: this.adbStatus })
      if (
        !force &&
        text === this.lastReport &&
        Date.now() - this.lastReportAt <
          (this.options.reportRefreshMs ?? REPORT_REFRESH_MS)
      )
        return
      if (this.options.report(devices, this.adbStatus)) {
        this.lastReport = text
        this.lastReportAt = Date.now()
      }
    } catch (error) {
      this.options.log(
        `testDevices: the devices could not be reported: ${(error as Error)?.message ?? String(error)}`,
      )
    }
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
   * two polls in a row (half a second apart) that list the same devices, so
   * a device still enumerating at the first listing is shared too; at the
   * `firstListingMs` deadline the last listing is taken as it is.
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
        const again = (await this.ownDevices()) ?? []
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

/** An adb status with this foreign server, or none. */
function withForeign(
  status: AdbStatus,
  foreign: AdbStatus['foreignServer'],
): AdbStatus {
  const out: AdbStatus = { ...status }
  delete out.foreignServer
  if (foreign != null) out.foreignServer = foreign
  return out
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
      ...(device.shaping == null ? {} : { shaping: device.shaping }),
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
    ...(device.shaping == null
      ? {}
      : { shaping: device.shaping as DeviceShaping }),
    ...(device.leaseMaxSeconds == null
      ? {}
      : { leaseMaxSeconds: device.leaseMaxSeconds }),
  }))
}

/** An object without its undefined fields, as JSON carries it. */
function definedOnly<T extends object>(value: T | undefined): T | undefined {
  if (value == null) return undefined
  return Object.fromEntries(
    Object.entries(value).filter((entry) => entry[1] !== undefined),
  ) as T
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
    out.push({
      id,
      ...text('name'),
      ...text('platform'),
      ...text('kind'),
      ...text('model'),
      ...text('osVersion'),
      ...text('state'),
      ...(typeof entry.ready === 'boolean' ? { ready: entry.ready } : {}),
      ...text('statusMessage'),
      ...(lease == null ? {} : { lease }),
      ...(reservations.length === 0 ? {} : { reservations }),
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
  /** `xcodebuild` with `env` (the chosen Xcode's `DEVELOPER_DIR`): its output to `log` (rejecting with the last lines), or answered for `-version`. */
  xcodebuild?: (
    args: string[],
    log?: string,
    env?: NodeJS.ProcessEnv,
  ) => Promise<string>
  /** The installed Xcodes with their iPhoneOS SDKs (`installedXcodes()` by default). */
  xcodes?: () => Promise<InstalledXcode[]>
  /** The home whose profile folders Xcode reads: the node user's. */
  userHome?: string
  /** Removes the build's project copy (`rmSync`, recursive and forced, by default). */
  remove?: (target: string) => void
  /** Whether a saved Xcode's `DEVELOPER_DIR` is still there (a directory check by default). */
  developerDirExists?: (developerDir: string) => boolean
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

/** Runs `xcodebuild`: with a log, its output goes there and a failure carries its last lines. */
export async function runXcodebuild(
  args: string[],
  log?: string,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  if (log == null)
    return await new Promise((resolve, reject) => {
      execFile(
        'xcodebuild',
        args,
        { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, env },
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
        env,
      })
      child.on('error', reject)
      child.on('exit', (code, signal) => {
        if (code === 0) resolve()
        else
          reject(
            new Error(
              `xcodebuild failed (${signal ?? `exit ${String(code)}`}):\n${tail(log, 20)}`,
            ),
          )
      })
    })
  } finally {
    closeSync(fd)
  }
  return ''
}
