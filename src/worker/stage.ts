import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import type {
  ArtifactOptions,
  ArtifactQuery,
  Json,
  NodeInfo,
} from '../../types/mason/index.js'
import { baseEnvironment, relativePath } from '../builder/config.js'
import {
  CommandFailure,
  Execution,
  MaskedLog,
  processSnapshot,
  type ProcessIdentity,
} from '../builder/execution.js'
import { noSymlinks } from '../config.js'
import {
  LinkError,
  type Link,
  type MethodTable,
  type Stream,
} from '../link/link.js'
import { globExpression } from '../master/rules.js'
import {
  redact,
  type Assignment,
  type RunReport,
  type SetupAssignment,
  type StageAssignment,
} from '../pipeline/assignment.js'
import { inside } from '../pipeline/context.js'
import { runSetupProbed, SetupFailed } from '../pipeline/setup.js'
import {
  forgetSecretFiles,
  recoverSecretFiles,
  removePrivateDir,
  runStage,
  secretForms,
  type StepRecord,
} from '../pipeline/stage.js'
import { baseInventory } from './baseInventory.js'
import { fullInventory, type FullInventory } from './inventory.js'
import {
  install,
  installable,
  toolEnvironment,
  type InstallRequest,
} from './tools/index.js'
import { defaultSources, fetchText, type ToolSources } from './tools/common.js'
import {
  readProjectTools,
  wantedProjectTools,
  type NodeRelease,
} from './tools/projectTools.js'
import { launchingXcode } from './tools/versions.js'
import type { KeyObject } from 'node:crypto'
import { helperPaths, helperRequest } from '../helper/server.js'
import { helperCommand, WITHOUT_HELPER } from '../node/service.js'
import { runningInstall, type RunningInstall } from '../release/install.js'
import { receiveUpdate, restartProcess } from './update.js'
import type { NodeType } from '../master/nodeTypes.js'
import {
  developerDir,
  systemInventory,
  systemRun,
  type SystemInventory,
  type SystemRun,
} from './system/index.js'
import {
  BREW_BOOTSTRAP,
  TART_ITEM,
  checklist,
  freeBytes,
  performItem,
  reconcile,
  reconcilePlan,
  type ItemContext,
  type Progress,
  type ReconcileItem,
} from './system/reconcile.js'
import {
  prepareXcode,
  removeSimulatorSet,
  simulatorSet,
} from './system/xcode.js'
import { xcodeLaunches } from './system/index.js'
import type {
  ProxmoxStepResult,
  TartInstallResult,
  VmHostFacts,
} from '../shared/api/vmHosts.js'
import { ProxmoxHost } from '../vmhost/proxmox.js'
import { LINUX_IDENTITY_RESET } from '../vmhost/identity.js'
import { vmHostMethods, type AnyVmHost } from './vmhost.js'
import { endLeftGits } from '../stoppableGit.js'
import { checkout } from './checkout.js'
import { localImports } from '../pipeline/localImports.js'
import { duration } from '../shared/format.js'
import {
  fetchArtifacts,
  publish,
  save,
  tests,
  type ArtifactContext,
} from './artifacts.js'
import type { TestFormat } from '../pipeline/tests.js'
import { GitBridge } from './gitProxy.js'
import { Journal } from './journal.js'
import { archive, type ArchiveContext, type Exec } from './apple/archive.js'
import {
  notarize,
  testflight,
  type DistributeContext,
} from './apple/distribute.js'
import { spawnExec } from './apple/exec.js'
import { resign } from './apple/resign.js'
import {
  createStageKeychain,
  removeStageKeychain,
  stageKeychainPath,
  sweepStageKeychains,
  type Command,
} from './apple/keychain.js'
import {
  exportOptions,
  installProfiles,
  removeProfiles,
  signingSnapshot,
  type SigningSnapshot,
} from './apple/profiles.js'
import type { StageSigning } from '../pipeline/assignment.js'

/** A signing stage's keychain, installed profiles and the settings it shows the stage. */
interface StageApple {
  signing: StageSigning
  keychain: string
  profiles: string[]
  exportOptions: string
  snapshot: SigningSnapshot
}

const run = promisify(execFile)

export interface WorkerOptions {
  /** The worker's data directory. */
  dir: string
  db: DatabaseSync
  version: string
  /** The master's current link. */
  link: () => Link | undefined
  /** Name, type and labels the master assigned. */
  assignment: () => { name: string; type: string; labels: string[] } | undefined
  inspect?: () => ProcessIdentity[]
  flushMs?: number
  /** Slots this worker offers; the master's setting for the node wins when lower. */
  slots?: number
  /** Where Xcodes are installed; `/Applications`. */
  applications?: string
  /** Where installers download from. */
  toolSources?: ToolSources
  /** The paired master's public key, for its signed updates. */
  masterKey?: () => KeyObject | undefined
  /** The privileged helper's socket. */
  helperSocket?: string
  /** Whether this is a master's own worker, which runs in its service. */
  inMaster?: boolean
  /** Why root should not run the helper from the installed files, if it should not. */
  installProblem?: () => FullInventory['files']
  /** How often the worker checks whether its helper appeared. Default 15 s. */
  helperWatchMs?: number
  /** How this Mason was installed; the running process's install by default. */
  install?: RunningInstall
  /** Restarts into a newly installed release; exits for the service manager by default. */
  restart?: () => void
  /** Runs system commands (xcodebuild, simctl, pkgutil, …) as the worker's user. */
  systemRun?: SystemRun
  /** Runs `xcodebuild`, `codesign`, `plutil`, `ditto`, `stapler`; real tools otherwise. */
  appleExec?: Exec
  /** Runs `security` and `openssl` for stage keychains. */
  appleCommand?: Command
  /** Whether the node's WebDriverAgent build is running, which an update also waits for. */
  wdaBusy?: () => boolean
  /** The worker's own log lines (the process log), apart from any stage's. */
  log?: (line: string) => void
  /** The user's home, where Xcode reads provisioning profiles. */
  home?: string
  /** How the worker reaches Apple's upload URLs. */
  appleFetch?: typeof fetch
  /** How often TestFlight and notary progress is asked of the master. */
  applePollMs?: number
  /** How long a tool's log may still take to save once its stage has ended. */
  keepLogMs?: number
  /** Calls the privileged helper; through its socket by default. */
  helper?: (op: string, args: Record<string, unknown>) => Promise<unknown>
  /**
   * How long a transfer from the master (an unstash, the Masonfile) waits for
   * the link to come back after it dropped; then the stage fails. Two minutes.
   */
  reconnectGraceMs?: number
  /** This node's VM host: a Mac's Tart or a Proxmox node's; none by default. */
  vmHost?: AnyVmHost | null
  /**
   * `--vm-host`: the node hosts VMs and runs no stages. The scheduler
   * skips it, and reconcile installs nothing for its node type.
   */
  vmHostOnly?: boolean
  /**
   * Clears a Linux guest's machine identity before its snapshot is cloned
   * (`node.scrub` with `clone`): `LINUX_IDENTITY_RESET` on Linux, and
   * nothing (undefined) on macOS, whose clones get a new serial number.
   */
  identityReset?: () => { ok: boolean; output: string } | undefined
}

/**
 * What a retiring machine's scrub removes, as full paths: in the worker's
 * data directory its identity, pairing and stage directories; in `home`'s
 * `Library/Keychains` the Mason keychains; and in `tmpdir` each of the
 * engine's per-lease browser profile roots (`mason-browsers-*`, `ProfileRoot`
 * in engine/pkg/browsers/devices.go) that `uid` owns, so no lease's profile
 * reaches the snapshot. On Linux `tmpdir` is the shared /tmp, so another
 * account's root is not this worker's to remove. The engine's Chromium
 * download in `home`'s `.maestro-d/browsers` is no target: a machine made
 * from the snapshot offers browsers without downloading it again.
 */
export function scrubTargets(options: {
  dataDir: string
  home: string
  tmpdir: string
  /** The worker's user; `process.getuid()` by default. */
  uid?: number
}): string[] {
  const { dataDir, home, tmpdir, uid = process.getuid?.() } = options
  const targets = [
    ...[
      'identity.key',
      'identity.pub',
      'tls.crt',
      'tls.key',
      'pairing.json',
      'pairing-file.json',
      'master.json',
      'assigned.json',
    ].map((name) => path.join(dataDir, name)),
    ...['checkouts', 'workspaces', 'sources', 'tmp', 'logs', 'keychains'].map(
      (name) => path.join(dataDir, name),
    ),
  ]
  const keychains = path.join(home, 'Library', 'Keychains')
  if (existsSync(keychains))
    for (const name of readdirSync(keychains))
      if (/^mason-.*\.keychain(-db)?$/.test(name))
        targets.push(path.join(keychains, name))
  if (existsSync(tmpdir))
    for (const name of readdirSync(tmpdir)) {
      if (!name.startsWith('mason-browsers-')) continue
      const root = path.join(tmpdir, name)
      const stat = lstatSync(root, { throwIfNoEntry: false })
      if (stat?.isDirectory() === true && (uid == null || stat.uid === uid))
        targets.push(root)
    }
  return targets
}

/**
 * Runs `LINUX_IDENTITY_RESET` when this worker is root. A worker that runs
 * as a service user (as Mason's service always does) cannot clear the
 * machine ID, so it leaves the reset undone (undefined), and the master
 * runs it as root through the VM's host before the snapshot.
 */
export function linuxIdentityReset(
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = process.getuid?.(),
): { ok: boolean; output: string } | undefined {
  if (platform !== 'linux' || uid !== 0) return undefined
  try {
    return {
      ok: true,
      output: execFileSync('bash', ['-c', LINUX_IDENTITY_RESET], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
      }),
    }
  } catch (error) {
    const failed = error as { stderr?: string; message: string }
    return { ok: false, output: failed.stderr ?? failed.message }
  }
}

/** How long a stage's transfer from the master waits for a dropped link to come back. */
export const RECONNECT_GRACE_MS = 2 * 60_000

/** Tools a stage can ask for that the system installs rather than the tools directory. */
const systemTools = ['xcode', 'simulators', 'brew', 'apt', 'dnf'] as const

/**
 * A stage key as one file name: other characters, and `_` itself, become
 * `_<hex>`, so names stay distinct. No `%`, which some tools in a stage's
 * paths read as an escape (Xcode's clang-stat-cache cannot open such a path).
 */
export const safe = (key: string): string =>
  key.replace(/[^A-Za-z0-9.-]/g, (c) => `_${c.charCodeAt(0).toString(16)}`)

async function walk(root: string): Promise<string[]> {
  const { readdir } = await import('node:fs/promises')
  const out: string[] = []
  const visit = async (dir: string): Promise<void> => {
    for (const entry of await readdir(path.join(root, dir), {
      withFileTypes: true,
    })) {
      if (entry.name === '.git') continue
      const relative = dir === '' ? entry.name : `${dir}/${entry.name}`
      if (entry.isDirectory()) await visit(relative)
      else if (entry.isFile() || entry.isSymbolicLink()) out.push(relative)
    }
  }
  await visit('')
  return out.sort()
}

/** The files under `root` matching any of `patterns` and none of `exclude`. */
export async function select(
  root: string,
  patterns: string | string[],
  exclude: string[] = [],
): Promise<string[]> {
  const include = (typeof patterns === 'string' ? [patterns] : patterns).map(
    globExpression,
  )
  const skip = exclude.map(globExpression)
  return (await walk(root)).filter(
    (file) =>
      include.some((pattern) => pattern.test(file)) &&
      !skip.some(
        (pattern) => pattern.test(file) || pattern.test(path.basename(file)),
      ),
  )
}

async function pack(
  root: string,
  files: string[],
  file: string,
): Promise<void> {
  const list = `${file}.list`
  writeFileSync(list, files.join('\n') + (files.length > 0 ? '\n' : ''), {
    mode: 0o600,
  })
  try {
    await run('tar', ['-czf', file, '-C', root, '-T', list], {
      env: baseEnvironment(),
    })
  } finally {
    rmSync(list, { force: true })
  }
}

async function unpack(file: string, into: string): Promise<void> {
  mkdirSync(into, { recursive: true })
  // Members are relative paths written by `pack`; tar refuses absolute and `..` members.
  await run('tar', ['-xzf', file, '-C', into], { env: baseEnvironment() })
}

/** How long a tool's log may take to save once its stage has ended. */
const KEEP_LOG_MS = 10_000

/**
 * The worker role: runs the setup runs and stages its master assigns,
 * journals their records, and reports them when the master's link is up,
 * replaying from the last acknowledged record after a reconnect.
 */
export class WorkerRuntime {
  readonly journal: Journal
  readonly bridge: GitBridge
  private readonly controllers = new Map<string, AbortController>()
  /**
   * What each stage's requests run in the worker itself (the Apple steps'
   * `xcodebuild`, the git of `ctx.checkout`), by run key: the stage's end
   * aborts them and waits. The same signal ends its uploads and downloads of
   * artifacts.
   */
  private readonly tools = new Map<
    string,
    {
      controller: AbortController
      running: Set<Promise<unknown>>
      /** The archives under way, each of which keeps the log of its tool. */
      archives: Set<Promise<unknown>>
      /** How many logs are being saved now, or wait to be. */
      keeping: number
      since: number
    }
  >()
  /** Stashes being fetched, by their file: one transfer however many stages ask. */
  private readonly downloads = new Map<string, Promise<void>>()
  private readonly executions = new Set<Promise<void>>()
  private installing: Promise<void> = Promise.resolve()
  private readonly busy = new Set<number>()
  private readonly workspaceLocks = new Map<string, Promise<void>>()
  private timer: NodeJS.Timeout | undefined
  private helperTimer: NodeJS.Timeout | undefined
  private helperSeen = false
  private helperSaid = false
  /** What is wrong with the installed files, read at the start and until it is corrected. */
  private files: FullInventory['files']
  private flushing: Promise<void> | undefined
  private again = false
  private stopped = false
  /** System software and settings, refreshed in the background. */
  private system: SystemInventory | undefined
  /** Why the last Homebrew bootstrap failed; cleared once Homebrew is there. */
  private brewError: string | undefined
  private refreshing: Promise<void> | undefined
  /** Stops the system scan, and kills its command, when the worker stops. */
  private readonly scanAbort = new AbortController()
  /** Whether the last system scan failed; a link that opens tries again. */
  private systemFailed = false
  /** The VM host's facts, as last read. */
  private vmFacts: VmHostFacts | undefined
  // One table for every methods() call: the node serves requests and streams
  // from separate calls, and update.install must see this table's count.
  private vmHostTable: ReturnType<typeof vmHostMethods> | undefined
  private vmFactsRead = 0
  private vmFactsKept = 0
  /** The node type's definition the master last sent. */
  private nodeType: NodeType | undefined
  private reconciling: Promise<void> | undefined
  private reconcileAgain = false
  /** Xcode bundles running stages use, by run key. */
  private readonly inUse = new Map<string, string>()
  /** Each running stage's Xcode details and private simulator set, by run key. */
  private readonly prepared = new Map<
    string,
    {
      xcode?: NonNullable<NodeInfo['xcode']>
      simulatorSet?: string
      apple?: StageApple
    }
  >()

  constructor(private readonly options: WorkerOptions) {
    this.journal = new Journal(options.db)
    this.bridge = new GitBridge(options.link)
  }

  private path(...parts: string[]): string {
    return path.join(this.options.dir, ...parts)
  }

  /** Recovers from a restart: runs that were in progress have no process any more. */
  async start(): Promise<void> {
    // Signing material a stage held when the worker stopped goes before anything runs.
    for (const held of this.journal.signing())
      await this.releaseSigning(held.key, held.keychain, held.profiles)
    // In the background: the start does not wait on `security`, and each
    // stage sweeps again before it makes a keychain.
    void this.sweepKeychains()
    for (const entry of this.journal.runs('running'))
      this.journal.finish(entry.key, {
        status: 'interrupted',
        reason: 'The worker restarted while this ran',
      } satisfies RunReport)
    this.journal.prune()
    // No git of a dead worker writes to a checkout beside this one's.
    await endLeftGits(this.path('git'))
    // Nothing runs yet: every stage directory is a dead stage's.
    await this.sweepStageDirs()
    this.trustMaster()
    this.checkFiles()
    // The VM host's facts on their own: a slow system scan does not hold them.
    void this.vmHostChanged()
    void this.refreshSystem()
    await this.bridge.listen()
    this.timer = setInterval(() => {
      this.flushSoon()
    }, this.options.flushMs ?? 250)
    this.timer.unref()
    // `mason worker --install` starts the worker before its helper.
    this.helperSeen = this.helperReady()
    this.helperTimer = setInterval(() => {
      this.watchHelper()
    }, this.options.helperWatchMs ?? 15_000)
    this.helperTimer.unref()
  }

  /**
   * When the helper appears or goes, hands it the master's key and tells the
   * master, so the node's checklist and placement follow at once.
   */
  watchHelper(): void {
    if (this.stopped) return
    // A Proxmox node's facts come through the helper, which restarts just
    // after the worker on an update: until a read succeeds the master does
    // not list this host, and sends nothing that would read them again.
    if (this.options.vmHost != null && this.vmFacts == null)
      void this.vmHostChanged()
    const corrected = this.files != null && this.checkFiles()
    const ready = this.helperReady()
    if (!ready && !this.helperSaid) {
      const inMaster = this.options.inMaster === true
      this.helperSaid = true
      this.options.log?.(
        `This worker has no privileged helper: ${WITHOUT_HELPER}. Run ${helperCommand(inMaster)} to add it, with the options the ${inMaster ? 'master' : 'worker'} was installed with.`,
      )
    }
    if (ready === this.helperSeen) {
      if (corrected) void this.refreshSystem()
      return
    }
    this.helperSeen = ready
    if (ready) this.trustMaster()
    this.checkFiles()
    void this.refreshSystem()
  }

  /** Reads what is wrong with the installed files; whether that changed. */
  private checkFiles(): boolean {
    const before = this.files?.problem
    this.files = this.options.installProblem?.()
    const now = this.files?.problem
    if (now === before) return false
    this.options.log?.(
      now == null
        ? 'Mason’s installed files are root’s now.'
        : `Notice: ${now}.`,
    )
    return true
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.scanAbort.abort(new Error('The worker is stopping'))
    clearInterval(this.timer)
    clearInterval(this.helperTimer)
    for (const controller of this.controllers.values())
      controller.abort(new Error('The worker is stopping'))
    const { vmHost } = this.options
    if (vmHost != null && 'close' in vmHost) vmHost.close()
    // Stopped runs finish writing their journal before the database closes.
    await Promise.allSettled([...this.executions])
    await this.flushing
    this.bridge.close()
  }

  private get run(): SystemRun {
    return this.options.systemRun ?? systemRun
  }

  private async helper(
    op: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    return await (
      this.options.helper ??
      ((name, values): Promise<unknown> =>
        helperRequest(this.helperSocket, name, values))
    )(op, args)
  }

  private helperReady(): boolean {
    return existsSync(this.helperSocket)
  }

  /** Re-reads system software and settings, then tells the master. */
  async refreshSystem(): Promise<void> {
    if (this.refreshing != null) return await this.refreshing
    this.refreshing = (async (): Promise<void> => {
      if (this.stopped) return
      await this.readVmHost()
      const base = this.inventory()
      const system = await systemInventory({
        os: base.os,
        arch: base.arch,
        xcodes: base.xcodes,
        run: this.run,
        signal: this.scanAbort.signal,
      })
      // A worker that stopped meanwhile has closed its journal.
      if (this.stopped) return
      this.system = system
      this.systemFailed = false
      const link = this.options.link()
      if (link != null && !link.closed && !this.stopped)
        try {
          link.event('node.inventory', { inventory: this.inventory() })
        } catch {
          // The next connection sends it.
        }
    })()
      .catch((error: unknown) => {
        // Stopping killed the scan: nothing failed.
        if (this.stopped) return
        this.systemFailed = true
        this.options.log?.(
          `System scan failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
      .finally(() => {
        this.refreshing = undefined
      })
    return await this.refreshing
  }

  /**
   * When a link to the master opens: a node with no system facts yet, or
   * whose last scan failed, scans again, so the master learns them on this
   * link. Once per link open, never from the flush timer, so a scan that
   * keeps failing is not retried in a loop.
   */
  linkOpened(): void {
    if (this.stopped || (this.system != null && !this.systemFailed)) return
    void this.refreshSystem()
  }

  /** Reads the VM host's facts; a host that cannot answer keeps its last ones. */
  private async readVmHost(): Promise<VmHostFacts | undefined> {
    const host = this.options.vmHost
    if (host == null) return undefined
    // Reads overlap: a slower one begun earlier must not undo a newer one.
    const read = ++this.vmFactsRead
    const facts = await host.facts().catch(() => undefined)
    if (facts != null && read > this.vmFactsKept) {
      this.vmFactsKept = read
      this.vmFacts = facts
    }
    return this.vmFacts
  }

  /** After a VM came or went: reads the facts again and tells the master. */
  private async vmHostChanged(): Promise<VmHostFacts | undefined> {
    const facts = await this.readVmHost()
    const link = this.options.link()
    if (link != null && !link.closed && !this.stopped)
      try {
        link.event('node.inventory', { inventory: this.inventory() })
      } catch {
        // The next connection sends it.
      }
    return facts
  }

  /**
   * Installs Tart, Homebrew first, through the helper: the reconcile `tart`
   * item, one install at a time like any other.
   */
  private async installTart(): Promise<TartInstallResult> {
    let log = ''
    const previous = this.installing
    let done!: () => void
    this.installing = new Promise<void>((resolve) => {
      done = resolve
    })
    await previous
    try {
      if (!this.helperReady())
        throw new Error(
          'The helper is not installed: run sudo mason worker --install',
        )
      await performItem(
        TART_ITEM,
        this.itemContext((text) => {
          log += text
        }),
      )
      await this.refreshSystem()
      const facts = await this.vmHostChanged()
      return { ok: true, log, ...(facts == null ? {} : { facts }) }
    } catch (error) {
      const facts = await this.readVmHost()
      return {
        ok: false,
        error: (error as Error).message,
        log,
        ...(facts == null ? {} : { facts }),
      }
    } finally {
      done()
    }
  }

  inventory(): FullInventory {
    const assigned = this.options.assignment()
    const quarantine = this.journal.quarantine()
    const full = this.baseFull(assigned, quarantine)
    const system = this.system
    const xcodes = full.xcodes.map((install) => {
      const launch = system?.launches[install.path]
      return launch == null
        ? install
        : {
            ...install,
            launches: launch.ok,
            ...(launch.error == null ? {} : { launchError: launch.error }),
          }
    })
    const state = {
      inventory: { ...full, xcodes, ...(system == null ? {} : { system }) },
      inUse: [...this.inUse.values()],
      ...(this.brewError == null || system?.brew != null
        ? {}
        : { brewError: this.brewError }),
    }
    return {
      ...state.inventory,
      ...(this.vmFacts == null ? {} : { vmHost: this.vmFacts }),
      ...(this.options.vmHostOnly === true ? { stages: false as const } : {}),
      checklist: checklist(this.nodeType, state, full.helper === 'ready'),
    }
  }

  private baseFull(
    assigned: ReturnType<WorkerOptions['assignment']>,
    quarantine: string | undefined,
  ): FullInventory {
    return {
      ...fullInventory(
        baseInventory({
          dir: this.options.dir,
          ...(assigned == null ? {} : assigned),
          version: this.options.version,
          ...(this.options.slots == null ? {} : { slots: this.options.slots }),
          ...(quarantine == null ? {} : { quarantine }),
        }),
        {
          toolsDir: this.path('tools'),
          ...(this.options.applications == null
            ? {}
            : { applications: this.options.applications }),
        },
      ),
      helper: this.helperReady() ? 'ready' : 'missing',
      install: (this.options.install ?? runningInstall()).kind,
      ...(this.files == null ? {} : { files: this.files }),
    }
  }

  /** What system items need from the node and the master. */
  private itemContext(log: (text: string) => void): ItemContext {
    return {
      log,
      helper: async (op, args): Promise<unknown> => await this.helper(op, args),
      authorize: async (
        version,
      ): Promise<{ url: string; cookie: string; pin?: string }> => {
        const link = this.options.link()
        if (link == null) throw new Error('The master is not connected')
        return (await link.request(
          'xcode.authorize',
          { version },
          5 * 60 * 1000,
        )) as { url: string; cookie: string; pin?: string }
      },
      mirror: async (version, file): Promise<void> => {
        await this.mirrorXcode(version, file)
      },
      installTool: async (request): Promise<void> => {
        const answer = await this.installTool(request)
        log(answer.log)
        if (!answer.ok) throw new Error(answer.error)
      },
      fetchRuntime: async (name, file): Promise<boolean> =>
        await this.fetchRuntime(name, file),
      storeRuntime: async (name, file): Promise<void> => {
        await this.storeRuntime(name, file)
      },
      run: this.run,
      scratch: this.path('tmp', 'system'),
      xcodes: () => this.inventory().xcodes,
      launches: async (install) => (await xcodeLaunches(install, this.run)).ok,
    }
  }

  /** Brings the node to its type's state; a request during a pass runs another pass after it. */
  reconcileType(type: NodeType | undefined): Promise<void> {
    if (type != null) this.nodeType = type
    if (this.reconciling != null) {
      this.reconcileAgain = true
      return this.reconciling
    }
    this.reconciling = (async (): Promise<void> => {
      do {
        this.reconcileAgain = false
        const current = this.nodeType
        // A `--vm-host` node runs no stages, so it needs none of its type's software.
        if (current == null || this.stopped || this.options.vmHostOnly === true)
          return
        await this.refreshSystem()
        const plan = reconcilePlan(current, {
          inventory: this.inventory(),
          inUse: [...this.inUse.values()],
        })
        if (plan.length === 0) continue
        let log = ''
        const results = await reconcile(plan, {
          ...this.itemContext((text) => {
            log += text
          }),
          helperReady: this.helperReady(),
          progress: (progress) => {
            this.options.link()?.event('node.progress', progress)
          },
          freeDisk: () => freeBytes(this.options.dir),
          thresholdBytes: current.diskThresholdGb * 1024 ** 3,
        })
        this.noteBrew(results)
        await this.refreshSystem()
        this.options.link()?.event('node.reconciled', {
          results,
          log: log.slice(-64 * 1024),
          inventory: this.inventory(),
        })
      } while (this.reconcileAgain && !this.stopped)
    })()
      .catch(() => undefined)
      .finally(() => {
        this.reconciling = undefined
      })
    return this.reconciling
  }

  /** Streams a downloaded Xcode to the master, which copies it to the host; refused once mirrored. */
  private async mirrorXcode(version: string, file: string): Promise<void> {
    const link = this.options.link()
    if (link == null) return
    const { createHash } = await import('node:crypto')
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file))
      hash.update(chunk as Buffer)
    const stream = link.openStream('xcode.mirror', {
      version,
      sha256: hash.digest('hex'),
      size: lstatSync(file).size,
    })
    const done = new Promise<void>((resolve, reject) => {
      stream.once('end', () => {
        resolve()
      })
      stream.once('abort', (reason: string) => {
        reject(new Error(reason))
      })
    })
    done.catch(() => undefined)
    try {
      for await (const chunk of createReadStream(file))
        await stream.write(chunk as Buffer)
      stream.end()
    } catch {
      // Refused (already mirrored, no host): the install goes on.
    }
    await done
  }

  private async fetchRuntime(name: string, file: string): Promise<boolean> {
    const link = this.options.link()
    if (link == null) throw new Error('The master is not connected')
    const { stored } = (await link.request('runtime.lookup', { name })) as {
      stored: boolean
    }
    if (!stored) return false
    const out = createWriteStream(file, { mode: 0o600 })
    const stream = link.openStream('runtime.get', { name })
    await new Promise<void>((resolve, reject) => {
      stream.on('data', (chunk: Buffer) => out.write(chunk))
      stream.once('end', () => {
        stream.end()
        out.end(() => {
          resolve()
        })
      })
      stream.once('abort', (reason: string) => {
        out.destroy()
        reject(new Error(`Runtime ${name}: ${reason}`))
      })
    })
    return true
  }

  private async storeRuntime(name: string, file: string): Promise<void> {
    const link = this.options.link()
    if (link == null) throw new Error('The master is not connected')
    const stream = link.openStream('runtime.put', { name })
    const done = new Promise<void>((resolve, reject) => {
      stream.once('end', () => {
        resolve()
      })
      stream.once('abort', (reason: string) => {
        reject(new Error(`Runtime ${name}: ${reason}`))
      })
    })
    done.catch(() => undefined)
    for await (const chunk of createReadStream(file))
      await stream.write(chunk as Buffer)
    stream.end()
    await done
  }

  /** Keeps a failed Homebrew bootstrap's error for the checklist; a success clears it. */
  private noteBrew(results: Progress[]): void {
    const bootstrap = results.find((entry) => entry.item === BREW_BOOTSTRAP.id)
    if (bootstrap?.state === 'done') this.brewError = undefined
    else if (bootstrap?.state === 'failed') this.brewError = bootstrap.error
  }

  /** A stage's system tools as reconciliation items: an Xcode, runtimes, packages. */
  private systemItems(request: {
    tool: string
    version?: string
    packages?: string[]
  }): ReconcileItem[] {
    const packages = request.packages ?? []
    switch (request.tool) {
      case 'xcode':
        return [
          {
            id: `xcode:${request.version ?? ''}`,
            kind: 'xcode',
            version: request.version ?? '',
          },
        ]
      case 'simulators':
        return packages.map((name) => ({
          id: `runtime:${name}`,
          kind: 'runtime',
          name,
        }))
      case 'brew':
        return [
          // Homebrew first, when the node has none.
          ...(this.system != null && this.system.brew == null
            ? [BREW_BOOTSTRAP]
            : []),
          ...packages.map(
            (formula): ReconcileItem => ({
              id: `brew:${formula}`,
              kind: 'brew',
              formula,
            }),
          ),
        ]
      default:
        return packages.map((name) => ({
          id: `${request.tool}:${name}`,
          kind: request.tool as 'apt' | 'dnf',
          package: name,
        }))
    }
  }

  /**
   * Runs one installer from the closed set, one at a time. The installer's
   * log comes back with the result, and the inventory after it.
   */
  private async installTool(params: unknown): Promise<{
    ok: boolean
    version?: string
    error?: string
    log: string
    inventory: FullInventory
  }> {
    const request = params as InstallRequest
    let log = ''
    const previous = this.installing
    let done!: () => void
    this.installing = new Promise<void>((resolve) => {
      done = resolve
    })
    await previous
    try {
      if ((systemTools as readonly string[]).includes(request?.tool)) {
        if (!this.helperReady())
          throw new Error(
            'The helper is not installed: run sudo mason worker --install',
          )
        const context = this.itemContext((text) => {
          log += text
        })
        // Tools-directory installs inside an item would wait on this one.
        context.installTool = async (): Promise<void> => {
          throw new Error('Not a system tool')
        }
        for (const item of this.systemItems(request))
          await performItem(item, context)
        await this.refreshSystem()
        return { ok: true, log, inventory: this.inventory() }
      }
      if (!(installable as readonly string[]).includes(request?.tool))
        throw new Error(`${String(request?.tool)} is not a tool Mason installs`)
      const base = this.inventory()
      // CocoaPods' native gems compile with the Xcode the stage asked for,
      // which an earlier request of the same stage may just have installed.
      let xcodeDir: string | undefined
      if (request.tool === 'cocoapods' && request.xcode != null) {
        const xcode = launchingXcode(request.xcode, base.xcodes ?? [])
        if (xcode == null)
          throw new Error(
            `No installed Xcode matches ${request.xcode}, which CocoaPods' native gems compile with`,
          )
        xcodeDir = developerDir(xcode.path)
      }
      const version = await install(request, {
        toolsDir: this.path('tools'),
        sources: this.options.toolSources ?? defaultSources,
        os: base.os,
        arch: base.arch,
        log: (text) => {
          log += text
        },
        ...(xcodeDir == null ? {} : { developerDir: xcodeDir }),
      })
      return { ok: true, version, log, inventory: this.inventory() }
    } catch (error) {
      return {
        ok: false,
        error: (error as Error).message,
        log,
        inventory: this.inventory(),
      }
    } finally {
      done()
    }
  }

  /**
   * Before a cloud machine is snapshotted: removes its identity, pairing,
   * stage directories, Mason keychains and the engine's browser profile
   * roots (`scrubTargets`), keeps its tools and caches, takes no further
   * stage, and reports, by full path, what went and anything that would not.
   */
  scrub(options: { clone?: boolean } = {}): {
    removed: string[]
    remaining: string[]
  } {
    this.stopped = true
    for (const controller of this.controllers.values())
      controller.abort(new Error('The machine is retiring'))
    const targets = scrubTargets({
      dataDir: this.options.dir,
      home: process.env.HOME ?? '/nonexistent',
      tmpdir: os.tmpdir(),
    })
    const removed: string[] = []
    for (const target of targets) {
      if (!existsSync(target)) continue
      rmSync(target, { recursive: true, force: true })
      removed.push(target)
    }
    const remaining = targets.filter((target) => existsSync(target))
    // A clone of a Linux guest needs a machine ID of its own.
    const reset =
      options.clone === true
        ? (this.options.identityReset ?? linuxIdentityReset)()
        : undefined
    if (reset?.ok === true) removed.push('machine-id')
    else if (reset != null) remaining.push('machine-id')
    return { removed, remaining }
  }

  /** Clears the quarantine after an operator checked the node (`mason recover`). */
  recover(): void {
    this.journal.setQuarantine(undefined)
  }

  /** Methods the worker accepts from its master. */
  private get helperSocket(): string {
    return (
      this.options.helperSocket ??
      helperPaths(process.platform === 'darwin' ? 'darwin' : 'linux').socket
    )
  }

  /**
   * Hands the master's key to the privileged helper, which keeps the first
   * one it gets and refuses any other. Without a helper this waits for
   * `sudo mason worker --install`.
   */
  trustMaster(): void {
    const key = this.options.masterKey?.()
    if (key == null) return
    void helperRequest(this.helperSocket, 'key.set', {
      publicKey: key.export({ type: 'spki', format: 'der' }).toString('base64'),
    }).catch(() => undefined)
  }

  /** A Proxmox step through the helper, answered with the facts after it. */
  private async proxmoxStep(
    step: (host: ProxmoxHost) => Promise<unknown>,
  ): Promise<ProxmoxStepResult> {
    const host = this.options.vmHost
    try {
      if (!(host instanceof ProxmoxHost))
        throw new Error('This node is not a Proxmox node')
      if (!this.helperReady())
        throw new Error(
          'The helper is not installed: run sudo mason worker --install',
        )
      const result = (await step(host)) as { steps?: string[] } | null
      const facts = await this.vmHostChanged()
      return {
        ok: true,
        steps: result?.steps ?? [],
        ...(facts == null ? {} : { facts }),
      }
    } catch (error) {
      const facts = await this.readVmHost()
      return {
        ok: false,
        error: (error as Error).message,
        steps: [],
        ...(facts == null ? {} : { facts }),
      }
    }
  }

  methods(): MethodTable {
    const install = this.options.install ?? runningInstall()
    const vmHost = (this.vmHostTable ??= vmHostMethods({
      host: () => this.options.vmHost ?? undefined,
      installTart: async () => await this.installTart(),
      // Under the host's lock, as proxmox.wan is: both rewrite the token file.
      proxmoxSetup: async (storage, bridge) =>
        await this.proxmoxStep(
          async (host) =>
            await host.settingUp(
              async () =>
                await this.helper('proxmox.setup', {
                  storage,
                  bridge,
                  dir: host.dir,
                }),
            ),
        ),
      proxmoxTemplate: async (distro) =>
        await this.proxmoxStep(async (host) => {
          const config = host.config()
          if (config == null)
            throw new Error('Set up Proxmox first: Mason has no token yet')
          return await this.helper('proxmox.template', {
            distro,
            storage: config.storage,
            bridge: config.bridge,
          })
        }),
      // Under the host's lock: no create is between its address check and
      // its config write while the node's addresses change.
      proxmoxWan: async (ip, mac) =>
        await this.proxmoxStep(
          async (host) =>
            await host.changeWan(
              ip,
              mac,
              async () =>
                await this.helper('proxmox.wan', { dir: host.dir, ip, mac }),
            ),
        ),
      changed: async () => await this.vmHostChanged(),
    }))
    return {
      streams: {
        ...vmHost.streams,
        'update.install': async (stream, params): Promise<void> => {
          await receiveUpdate(stream, params, {
            masterKey: () => this.options.masterKey?.(),
            version: this.options.version,
            busy: () =>
              this.executions.size > 0 ||
              this.options.wdaBusy?.() === true ||
              vmHost.busy(),
            install,
            scratch: this.path('tmp', 'updates'),
            helperSocket: this.helperSocket,
            inMaster: this.options.inMaster === true,
            renew: () => this.files?.renewable === true,
            restart: () => {
              ;(this.options.restart ?? ((): void => restartProcess(install)))()
            },
          })
        },
      },
      requests: {
        ...vmHost.requests,
        'worker.state': () => ({
          inventory: this.inventory(),
          runs: this.journal
            .runs()
            .map((entry) => ({ key: entry.key, status: entry.status })),
        }),
        'setup.run': (params) => this.accept(params as SetupAssignment),
        'stage.run': (params) => this.accept(params as StageAssignment),
        'tools.install': async (params) => await this.installTool(params),
        'node.scrub': (params): { removed: string[]; remaining: string[] } =>
          this.scrub({
            clone: (params as { clone?: unknown } | null)?.clone === true,
          }),
        'node.reconcile': (params): { started: true } => {
          const type = (params as { type?: NodeType }).type
          void this.reconcileType(type)
          return { started: true }
        },
        'job.forget': (params): null => {
          this.forgetJob(String((params as { job?: unknown }).job))
          return null
        },
        'stage.cancel': (params): { known: boolean } => {
          const key = (params as { key?: unknown }).key
          this.controllers
            .get(String(key))
            ?.abort(new Error('Cancelled by the master'))
          return { known: this.controllers.has(String(key)) }
        },
      },
    }
  }

  private accept(assignment: Assignment): { accepted: true } {
    if (this.stopped) throw new Error('The worker is stopping')
    if (this.journal.quarantine() != null)
      throw new Error('This worker is quarantined')
    if (
      typeof assignment?.key !== 'string' ||
      typeof assignment.token !== 'string'
    )
      throw new Error('Invalid assignment')
    if (this.journal.get(assignment.key) != null) return { accepted: true }
    this.journal.start(
      assignment.key,
      assignment.kind === 'setup' ? 'setup' : 'stage',
      redact(assignment),
    )
    const controller = new AbortController()
    this.controllers.set(assignment.key, controller)
    const execution = this.execute(assignment, controller.signal).finally(
      () => {
        this.controllers.delete(assignment.key)
        this.executions.delete(execution)
        this.flushSoon()
      },
    )
    this.executions.add(execution)
    return { accepted: true }
  }

  private slot(): number {
    let slot = 0
    while (this.busy.has(slot)) slot++
    this.busy.add(slot)
    return slot
  }

  /** The stage's workspace: its slot's checkout, or a custom path under a workspace root. */
  private workspace(
    assignment: SetupAssignment | StageAssignment,
    slot: number,
  ): string {
    if (assignment.kind === 'setup')
      return this.path('checkouts', `setup-${slot}`, assignment.project)
    const custom = assignment.workspace.path
    if (custom == null)
      return this.path('checkouts', String(slot), assignment.project)
    if (custom.split('/').includes('..'))
      throw new Error('A workspace path cannot contain ..')
    if (path.isAbsolute(custom)) {
      const root = assignment.workspaceRoots.find(
        (entry) => custom === entry || custom.startsWith(entry + '/'),
      )
      if (root == null)
        throw new Error(
          `${custom} is not under one of this node's workspace roots`,
        )
      mkdirSync(root, { recursive: true, mode: 0o700 })
      return inside(root, path.relative(root, custom))
    }
    const root = this.path('workspaces')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    return inside(root, custom)
  }

  /** A stage's private directory; its checkout's secret-file list sits beside it. */
  private stageDir(key: string): string {
    return this.path('tmp', `stage-${safe(key)}`)
  }

  private async lockWorkspace(
    dir: string,
    log: (text: string) => void,
  ): Promise<() => void> {
    const previous = this.workspaceLocks.get(dir)
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = (previous ?? Promise.resolve()).then(() => held)
    this.workspaceLocks.set(dir, chained)
    if (previous != null) {
      log(`Waiting for another stage to finish with ${dir}\n`)
      await previous
    }
    return () => {
      release()
      if (this.workspaceLocks.get(dir) === chained)
        this.workspaceLocks.delete(dir)
    }
  }

  private async execute(
    assignment: Assignment,
    signal: AbortSignal,
  ): Promise<void> {
    const { key } = assignment
    const secrets =
      assignment.kind === 'setup'
        ? []
        : [
            ...Object.values(assignment.secrets),
            ...[
              ...Object.values(assignment.files),
              ...(assignment.inject ?? []).map((file) => file.contents),
            ].map((contents) => Buffer.from(contents, 'base64').toString()),
          ]
    mkdirSync(this.path('logs'), { recursive: true, mode: 0o700 })
    const logFile = this.path('logs', `${safe(key)}.log`)
    rmSync(logFile, { force: true })
    let buffered = ''
    const flushLog = (): void => {
      if (buffered === '') return
      this.journal.append(key, 'log', buffered)
      buffered = ''
    }
    const log = new MaskedLog(
      logFile,
      secretForms(secrets),
      64 * 1024 * 1024,
      undefined,
      (text) => {
        buffered += text
        if (buffered.length >= 32 * 1024) flushLog()
      },
    )
    const logTimer = setInterval(flushLog, 100)
    const say = (text: string): void => {
      log.write(text)
    }
    const slot = this.slot()
    let release: (() => void) | undefined
    let source: string | undefined
    let report: RunReport
    // The stage's timeout covers its checkout too, not only its function.
    const deadline =
      assignment.kind === 'setup'
        ? undefined
        : AbortSignal.timeout(assignment.timeout * 1000)
    const preparing =
      deadline == null ? signal : AbortSignal.any([signal, deadline])
    try {
      const dir = this.workspace(assignment, slot)
      if (assignment.kind !== 'setup' && assignment.workspace.path != null)
        release = await this.lockWorkspace(dir, say)
      if (signal.aborted) throw signal.reason
      // Before the checkout moves the tree: what a dead worker's secret files
      // replaced goes back onto the commit it came from.
      if (assignment.kind !== 'setup') {
        recoverSecretFiles(dir, this.stageDir(assignment.key), say)
        await this.prepareStage(assignment, say)
      }
      const ticket = { key, token: assignment.token }
      if (assignment.kind === 'setup' || assignment.checkout.enabled)
        await checkout({
          dir,
          repository: assignment.repository,
          commit: assignment.commit,
          repositories: assignment.repositories,
          ...(assignment.kind !== 'setup' && assignment.checkout.depth != null
            ? { depth: assignment.checkout.depth }
            : {}),
          submodules:
            assignment.kind !== 'setup' && assignment.checkout.submodules,
          lfs: assignment.kind !== 'setup' && assignment.checkout.lfs,
          mode:
            assignment.kind === 'setup' ? 'clean' : assignment.workspace.mode,
          bridge: this.bridge,
          records: this.path('git'),
          ticket,
          log: say,
          signal: preparing,
        })
      else {
        // No checkout: the workspace starts empty (or as left, with reuse).
        if (assignment.workspace.mode === 'clean')
          rmSync(dir, { recursive: true, force: true })
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        source = this.path('sources', String(slot), assignment.project)
        await this.stageSource(assignment, source, ticket, say, preparing)
      }
      // A clean checkout reset the tree: whatever recovery could not clean is gone.
      if (assignment.kind !== 'setup' && assignment.workspace.mode === 'clean')
        forgetSecretFiles(dir, this.stageDir(assignment.key))
      if (signal.aborted) throw signal.reason
      if (assignment.kind === 'setup')
        report = await this.setup(assignment, dir, log, signal)
      else {
        for (const name of assignment.stashes)
          await this.download(assignment, name, say, preparing)
        for (const entry of assignment.cache)
          await this.restoreCache(assignment.project, entry.key, dir)
        report =
          assignment.kind === 'script'
            ? await this.script(assignment, dir, log, signal)
            : await this.stage(assignment, dir, log, signal, source ?? dir)
        if (report.status === 'succeeded' || report.status === 'unstable')
          for (const entry of assignment.cache)
            await this.saveCache(
              assignment.project,
              entry.key,
              entry.paths,
              dir,
            )
      }
    } catch (error) {
      const late = deadline?.aborted === true && !signal.aborted
      const message = late
        ? `The checkout ran past the stage's timeout of ${duration(assignment.kind === 'setup' ? 0 : assignment.timeout * 1000)}`
        : error instanceof Error
          ? error.message
          : String(error)
      say(`${message}\n`)
      report = {
        status: signal.aborted ? 'cancelled' : late ? 'timed_out' : 'failed',
        reason: message,
      }
    } finally {
      release?.()
      this.busy.delete(slot)
      await this.releaseStage(key)
    }
    if (report.quarantine != null) this.journal.setQuarantine(report.quarantine)
    log.write('', true)
    clearInterval(logTimer)
    flushLog()
    this.journal.finish(key, report)
  }

  private async setup(
    assignment: SetupAssignment,
    dir: string,
    log: MaskedLog,
    signal: AbortSignal,
  ): Promise<RunReport> {
    const entry =
      assignment.entrypoint ??
      (existsSync(path.join(dir, 'Masonfile.ts'))
        ? 'Masonfile.ts'
        : 'Masonfile.js')
    const masonfile = inside(dir, relativePath(entry))
    const scratch = this.path('tmp')
    mkdirSync(scratch, { recursive: true, mode: 0o700 })
    try {
      const { graph, probe } = await runSetupProbed({
        masonfile,
        checkout: dir,
        context: assignment.context,
        ...(assignment.probe == null ? {} : { probe: assignment.probe }),
        scratch,
        log,
        timeoutSeconds: assignment.timeout,
        signal,
        ...(this.options.inspect == null
          ? {}
          : { inspect: this.options.inspect }),
      })
      // Stages that need Xcode and name none use the repository's .xcode-version.
      const file = path.join(dir, '.xcode-version')
      const xcodeVersion =
        existsSync(file) &&
        lstatSync(file).isFile() &&
        lstatSync(file).size < 256
          ? readFileSync(file, 'utf8')
          : undefined
      const wanted = wantedProjectTools(graph)
      const tools =
        wanted.length === 0
          ? undefined
          : await readProjectTools(
              dir,
              wanted,
              async () =>
                JSON.parse(
                  await fetchText(
                    `${(this.options.toolSources ?? defaultSources).node}/index.json`,
                    signal,
                  ),
                ) as NodeRelease[],
            )
      return {
        status: 'succeeded',
        value: graph as Json,
        ...(xcodeVersion == null ? {} : { xcodeVersion }),
        ...(tools == null ? {} : { projectTools: tools }),
        ...(probe == null ? {} : { probe }),
      }
    } catch (error) {
      if (error instanceof SetupFailed)
        return {
          status: signal.aborted
            ? 'cancelled'
            : error.message === 'Setup timed out'
              ? 'timed_out'
              : 'failed',
          reason: error.message,
        }
      throw error
    }
  }

  /**
   * Readies a stage's Xcode (first launch when needed; the log starts with
   * `xcodebuild -version`, path and SDKs) and, for a stage that lists
   * simulators, a device set of its own.
   */
  private async prepareStage(
    assignment: StageAssignment,
    log: (text: string) => void,
  ): Promise<void> {
    const prepared: {
      xcode?: NonNullable<NodeInfo['xcode']>
      simulatorSet?: string
      apple?: StageApple
    } = {}
    this.prepared.set(assignment.key, prepared)
    if (assignment.developerDir != null) {
      this.inUse.set(
        assignment.key,
        path.dirname(path.dirname(assignment.developerDir)),
      )
      prepared.xcode = await prepareXcode(assignment.developerDir, {
        run: this.run,
        helper: async (op, args) => await this.helper(op, args),
        log,
      })
    }
    if ((assignment.tools?.simulators ?? []).length > 0)
      prepared.simulatorSet = simulatorSet(this.stageDir(assignment.key))
    if (assignment.apple != null) {
      const signing = assignment.apple
      const dir = this.path('keychains')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const keychain = stageKeychainPath(dir, assignment.key)
      // A keychain an earlier stage left would lock itself on the search
      // list and stall every keychain search on the Mac.
      for (const orphan of await sweepStageKeychains(
        this.options.dir,
        this.options.appleCommand,
      ))
        log(`Removed the orphaned keychain ${orphan} from the search list\n`)
      // Recorded first, so a crash before the stage ends still removes it.
      this.journal.setSigning(assignment.key, { keychain, profiles: [] })
      await createStageKeychain(
        keychain,
        signing.identity,
        this.options.appleCommand,
      )
      const profiles = installProfiles(signing, this.options.home)
      this.journal.setSigning(assignment.key, { keychain, profiles })
      const exportFile = path.join(
        this.stageDir(assignment.key),
        'ExportOptions.plist',
      )
      mkdirSync(path.dirname(exportFile), { recursive: true, mode: 0o700 })
      writeFileSync(exportFile, exportOptions(signing))
      prepared.apple = {
        signing,
        keychain,
        profiles,
        exportOptions: exportFile,
        snapshot: signingSnapshot(signing, keychain, exportFile),
      }
      log(
        `Signing with ${signing.identity.name}; profiles ${signing.profiles.map((profile) => profile.name).join(', ')}\n`,
      )
    }
  }

  /**
   * At start, after the journal's signing is released, in the background:
   * Mason stage keychains under the worker's directory still on the search
   * list (an older Mason's, or one whose removal failed) are removed, and
   * named in the log. Only on a Mac, or with a `security` of the test's own.
   * Never rejects.
   */
  private async sweepKeychains(): Promise<void> {
    if (process.platform !== 'darwin' && this.options.appleCommand == null)
      return
    try {
      for (const keychain of await sweepStageKeychains(
        this.options.dir,
        this.options.appleCommand,
      ))
        this.options.log?.(
          `Removed the orphaned stage keychain ${keychain} from the search list`,
        )
    } catch (error) {
      this.options.log?.(
        `Could not check the keychain search list: ${(error as Error)?.message ?? String(error)}`,
      )
    }
  }

  /** Removes a stage's keychain from the search list and deletes it with the profiles it installed. */
  private async releaseSigning(
    key: string,
    keychain: string,
    profiles: string[],
  ): Promise<void> {
    await removeStageKeychain(keychain, this.options.appleCommand).catch(
      () => undefined,
    )
    removeProfiles(profiles)
    this.journal.clearSigning(key)
  }

  /**
   * Ends a stage's tools, signing and simulators, removes its private
   * directory with any a failed removal left, and, when disk is short, lets
   * reconciliation clean up.
   */
  private async releaseStage(key: string): Promise<void> {
    const prepared = this.prepared.get(key)
    this.prepared.delete(key)
    this.inUse.delete(key)
    await this.endTools(key)
    this.tools.delete(key)
    for (const held of this.journal.signing())
      if (held.key === key)
        await this.releaseSigning(held.key, held.keychain, held.profiles)
    if (prepared?.simulatorSet != null)
      await removeSimulatorSet(
        prepared.simulatorSet,
        this.run,
        prepared.xcode == null
          ? {}
          : {
              DEVELOPER_DIR: path.join(
                prepared.xcode.path,
                'Contents',
                'Developer',
              ),
            },
      ).catch(() => undefined)
    await this.sweepStageDirs(key)
    const type = this.nodeType
    if (
      type != null &&
      !this.stopped &&
      freeBytes(this.options.dir) < type.diskThresholdGb * 1024 ** 3
    )
      void this.reconcileType(undefined)
  }

  /** A stage's non-secret environment, with its tools first on `PATH` and its Xcode. */
  private stageEnvironment(
    assignment: StageAssignment,
  ): Record<string, string> {
    const prepared = this.prepared.get(assignment.key)
    return {
      ...(prepared?.simulatorSet == null
        ? {}
        : { MASON_SIMULATOR_SET: prepared.simulatorSet }),
      ...assignment.env,
      ...toolEnvironment(
        assignment.tools,
        this.path('tools'),
        process.env.PATH ?? '',
      ),
      ...(assignment.developerDir == null
        ? {}
        : { DEVELOPER_DIR: assignment.developerDir }),
    }
  }

  private node(key?: string): NodeInfo {
    const inventory = this.inventory()
    const prepared = key == null ? undefined : this.prepared.get(key)
    return {
      name: inventory.name,
      type: inventory.type,
      os: inventory.os,
      arch: inventory.arch,
      labels: inventory.labels,
      ...(prepared?.xcode == null ? {} : { xcode: prepared.xcode }),
      ...(prepared?.simulatorSet == null
        ? {}
        : { simulatorSet: prepared.simulatorSet }),
    }
  }

  /**
   * Where a stage with no checkout finds its Masonfile: the master sends
   * the file itself, so the node gets none of the repository. A Masonfile
   * that imports other files of the repository at run time gets a shallow
   * copy of the pinned commit instead, without its history.
   */
  private async stageSource(
    assignment: StageAssignment,
    source: string,
    ticket: { key: string; token: string },
    say: (text: string) => void,
    signal: AbortSignal,
  ): Promise<void> {
    let given: { path: string; text: string } | undefined
    for (;;)
      try {
        given = await this.request<{ path: string; text: string }>(
          'stage.masonfile',
          ticket,
          60_000,
        )
        break
      } catch (error) {
        if (!(error instanceof LinkError)) throw error
        // A dropped link: asked again once the master is back.
        if (error.code === 'closed') {
          say('The master is unreachable; waiting to fetch the Masonfile\n')
          await this.reconnected(signal)
          continue
        }
        // A master too old to send it: the shallow copy below.
        say(`The master sent no Masonfile (${error.message})\n`)
        break
      }
    const imports = given == null ? [] : localImports(given.text)
    if (given != null && imports.length === 0) {
      rmSync(source, { recursive: true, force: true })
      const file = path.join(source, relativePath(given.path))
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, given.text + '\n', { mode: 0o600 })
      say(`Running ${given.path} from the master, with no checkout\n`)
      return
    }
    if (imports.length > 0)
      say(
        `${given!.path} imports ${imports.join(', ')}: fetching the pinned commit alone\n`,
      )
    await checkout({
      dir: source,
      repository: assignment.repository,
      commit: assignment.commit,
      repositories: [],
      depth: 1,
      submodules: false,
      lfs: false,
      mode: 'clean',
      bridge: this.bridge,
      records: this.path('git'),
      ticket,
      log: say,
      signal,
    })
  }

  private async stage(
    assignment: StageAssignment,
    dir: string,
    log: MaskedLog,
    signal: AbortSignal,
    source: string,
  ): Promise<RunReport> {
    const entry =
      assignment.entrypoint ??
      (existsSync(path.join(source, 'Masonfile.ts'))
        ? 'Masonfile.ts'
        : 'Masonfile.js')
    const privateDir = this.stageDir(assignment.key)
    // Now, for `since`: what the stage starts comes after.
    this.stageTools(assignment.key)
    const result = await runStage({
      snapshot: {
        masonfile: inside(source, relativePath(entry)),
        function: assignment.function ?? '',
        workspace: dir,
        privateDir,
        run: assignment.run,
        stage: {
          name: assignment.stage,
          attempt: assignment.attempt,
          matrix: assignment.matrix,
        },
        node: this.node(assignment.key),
        env: this.stageEnvironment(assignment),
        secrets: assignment.secrets,
        files: assignment.files,
        buildNumbers: assignment.buildNumbers,
        outputs: assignment.outputs,
        ...(this.prepared.get(assignment.key)?.apple == null
          ? {}
          : {
              apple: {
                signing: this.prepared.get(assignment.key)!.apple!.snapshot,
              },
            }),
      },
      log,
      timeout: assignment.timeout,
      ...(assignment.activityTimeout == null
        ? {}
        : { activityTimeout: assignment.activityTimeout }),
      continueOnError: assignment.continueOnError,
      signal,
      release: async () => await this.endTools(assignment.key),
      steps: async (method, args) =>
        await this.service(
          assignment,
          dir,
          (text) => log.write(text),
          method,
          args as unknown[],
        ),
      output: async (stage) => await this.output(assignment, stage, signal),
      onStep: (step: StepRecord) =>
        this.journal.append(assignment.key, 'step', JSON.stringify(step)),
      onDescribe: (text) =>
        this.journal.append(assignment.key, 'describe', text),
      ...(this.options.inspect == null
        ? {}
        : { inspect: this.options.inspect }),
    })
    return result
  }

  /** A script Masonfile, run exactly as the builder runs it: every secret and file in its environment. */
  private async script(
    assignment: StageAssignment,
    dir: string,
    log: MaskedLog,
    signal: AbortSignal,
  ): Promise<RunReport> {
    const entry =
      assignment.entrypoint ??
      (existsSync(path.join(dir, 'Masonfile.ts'))
        ? 'Masonfile.ts'
        : 'Masonfile.js')
    const masonfile = inside(dir, relativePath(entry))
    const resultFile = this.path('tmp', `result-${safe(assignment.key)}.json`)
    mkdirSync(path.dirname(resultFile), { recursive: true, mode: 0o700 })
    rmSync(resultFile, { force: true })
    const injected: string[] = []
    const fileEnv: Record<string, string> = {}
    for (const file of assignment.inject ?? []) {
      const target = inside(dir, relativePath(file.destination))
      mkdirSync(path.dirname(target), { recursive: true })
      rmSync(target, { force: true })
      writeFileSync(target, Buffer.from(file.contents, 'base64'), {
        mode: 0o600,
        flag: 'wx',
      })
      injected.push(target)
      if (file.env != null) fileEnv[file.env] = target
    }
    const execution = new Execution(
      log,
      this.options.inspect ?? processSnapshot,
    )
    let stopped: RunReport['status'] | undefined
    const stop = (why: 'cancelled' | 'timed_out') => (): void => {
      stopped ??= why
      void execution.stop()
    }
    const timer = setTimeout(stop('timed_out'), assignment.timeout * 1000)
    const cancel = stop('cancelled')
    signal.addEventListener('abort', cancel, { once: true })
    let exitCode: number | undefined
    let failed = false
    try {
      await execution.run(process.execPath, [masonfile], dir, {
        ...baseEnvironment(),
        ...this.stageEnvironment(assignment),
        ...assignment.secrets,
        ...fileEnv,
        MASON_APP: assignment.project,
        MASON_BRANCH: assignment.run.branch,
        MASON_COMMIT: assignment.commit,
        MASON_JOB_ID: assignment.job,
        MASON_WORKSPACE: dir,
        MASON_RESULT_FILE: resultFile,
        MASON_PLATFORMS: (assignment.platforms ?? []).join(','),
      })
    } catch (error) {
      failed = true
      if (error instanceof CommandFailure && error.code != null)
        exitCode = error.code
      if (stopped == null)
        log.write('\nBuild execution did not complete successfully.\n')
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      for (const file of injected) rmSync(file, { force: true })
    }
    const safeStop = await execution.stop()
    let value: Json | undefined
    if (existsSync(resultFile)) {
      noSymlinks(resultFile)
      if (lstatSync(resultFile).isFile() && lstatSync(resultFile).size <= 65536)
        try {
          value = JSON.parse(readFileSync(resultFile, 'utf8')) as Json
        } catch {
          log.write('The build result file is not JSON; ignoring it.\n')
        }
      rmSync(resultFile, { force: true })
    }
    const status: RunReport['status'] =
      stopped ??
      (failed
        ? assignment.continueOnError
          ? 'unstable'
          : 'failed'
        : 'succeeded')
    return {
      status,
      ...(value === undefined ? {} : { value }),
      ...(exitCode == null ? {} : { exitCode }),
      ...(safeStop
        ? {}
        : {
            quarantine: execution.quarantineReason ?? 'Build processes remain',
          }),
    }
  }

  private async request<T>(
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<T> {
    const link = this.options.link()
    if (link == null)
      throw new LinkError('The master is not connected', 'closed')
    return (await link.request(method, params, timeoutMs)) as T
  }

  /**
   * Waits for the master's link after it dropped, up to the grace period;
   * past it, the link's error.
   */
  private async reconnected(signal: AbortSignal): Promise<Link> {
    const grace = this.options.reconnectGraceMs ?? RECONNECT_GRACE_MS
    const deadline = Date.now() + grace
    for (;;) {
      const link = this.options.link()
      if (link != null && !link.closed) return link
      if (signal.aborted) throw signal.reason
      if (Date.now() >= deadline)
        throw new LinkError(
          `Link closed: the master did not reconnect within ${grace >= 10_000 ? `${Math.round(grace / 1000)} s` : `${grace} ms`}`,
          'closed',
        )
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  /** Waits for the master's link. */
  private async connected(signal: AbortSignal): Promise<void> {
    while (this.options.link() == null) {
      if (signal.aborted) throw signal.reason
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  /** `ctx.output` of a stage that was not finished when this one was assigned, waiting while the master is away. */
  private async output(
    assignment: StageAssignment,
    stage: string,
    signal: AbortSignal,
  ): Promise<Json> {
    for (;;) {
      await this.connected(signal)
      try {
        const answer = await this.request<{ pending?: true; value?: Json }>(
          'run.output',
          {
            key: assignment.key,
            token: assignment.token,
            stage,
          },
        )
        if (answer.pending !== true) return answer.value ?? null
      } catch (error) {
        if (!(error instanceof LinkError) || error.code !== 'closed')
          throw error
      }
    }
  }

  private async service(
    assignment: StageAssignment,
    dir: string,
    say: (text: string) => void,
    method: string,
    args: unknown[],
  ): Promise<unknown> {
    const ticket = { key: assignment.key, token: assignment.token }
    switch (method) {
      case 'stash': {
        const [name, paths, options] = args as [
          string,
          string | string[],
          { exclude?: string[] },
        ]
        if (
          typeof name !== 'string' ||
          !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(name)
        )
          throw new Error('Invalid stash name')
        const files = await select(dir, paths, options?.exclude ?? [])
        if (files.length === 0)
          throw new Error(`Stash ${name} matched no files`)
        const target = this.path('stashes', assignment.job, `${name}.tar`)
        mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
        await pack(dir, files, target)
        this.journal.addUpload(assignment.key, name, target)
        // Upload now when the master is there; otherwise the stash goes with the result.
        try {
          await this.upload(assignment.key, ticket.token, name, target)
        } catch (error) {
          if (error instanceof LinkError && error.code === 'closed') return null
          // The master refused it (too large, or the stage is no longer assigned).
          this.journal.uploaded(assignment.key, name)
          throw error
        }
        return null
      }
      case 'unstash': {
        const [name, options] = args as [string, { into?: string }]
        const file = this.path('stashes', assignment.job, `${name}.tar`)
        if (!existsSync(file))
          await this.download(
            assignment,
            name,
            say,
            this.controllers.get(assignment.key)?.signal ??
              new AbortController().signal,
          )
        await unpack(file, inside(dir, options?.into ?? '.'))
        return null
      }
      case 'cache.restore': {
        const [cacheKey] = args as [string]
        return await this.restoreCache(assignment.project, cacheKey, dir)
      }
      case 'cache.save': {
        const [cacheKey, paths] = args as [string, string[]]
        await this.saveCache(assignment.project, cacheKey, paths, dir)
        return null
      }
      case 'checkout': {
        const [, options] = args as [
          string,
          { repository: string; ref?: string; path: string },
        ]
        // Asked for before anything is awaited: the stage may have ended by then.
        const tools = this.stageTools(assignment.key)
        const { commit } = await this.request<{ commit: string }>(
          'git.prepare',
          {
            ...ticket,
            repository: options.repository,
            ...(options.ref == null ? {} : { ref: options.ref }),
          },
        )
        tools.controller.signal.throwIfAborted()
        const running = checkout({
          dir: inside(dir, relativePath(options.path)),
          repository: options.repository,
          commit,
          repositories: [],
          submodules: false,
          lfs: false,
          mode: 'clean',
          bridge: this.bridge,
          records: this.path('git'),
          ticket,
          log: say,
          signal: tools.controller.signal,
          // The stage's own processes may use the directory too.
          since: tools.since,
        })
        tools.running.add(running)
        try {
          await running
        } finally {
          tools.running.delete(running)
        }
        return null
      }
      case 'git.tag': {
        const [name, options] = args as [
          string,
          { message?: string; push?: boolean },
        ]
        await run(
          'git',
          options?.message == null
            ? ['tag', '--', name, assignment.commit]
            : [
                'tag',
                '-a',
                '-m',
                options.message,
                '--',
                name,
                assignment.commit,
              ],
          {
            cwd: dir,
            env: {
              ...baseEnvironment(),
              GIT_COMMITTER_NAME: 'Mason',
              GIT_COMMITTER_EMAIL: 'mason@localhost',
            },
          },
        )
        if (options?.push === true)
          await this.request('git.tag', {
            ...ticket,
            name,
            ...(options.message == null ? {} : { message: options.message }),
          })
        return null
      }
      case 'apple.archive': {
        const { archives } = this.stageTools(assignment.key)
        const running = archive(
          this.appleContext(assignment, dir, say),
          args[1] as never,
        )
        archives.add(running)
        try {
          return await running
        } finally {
          archives.delete(running)
        }
      }
      case 'apple.resign':
        return await resign(
          this.appleContext(assignment, dir, say),
          args[1] as never,
        )
      case 'apple.testflight':
        return await testflight(
          this.distributeContext(assignment, dir, say),
          args[1] as never,
        )
      case 'apple.notarize':
        return await notarize(
          this.distributeContext(assignment, dir, say),
          args[1] as never,
        )
      case 'publish':
        return await publish(
          this.artifactContext(assignment, dir, say),
          args[1] as never,
        )
      case 'artifacts.save': {
        const [name, paths, options] = args as [
          string,
          string | string[],
          ArtifactOptions,
        ]
        await save(
          this.artifactContext(assignment, dir, say),
          name,
          paths,
          options,
        )
        return null
      }
      case 'artifacts.fetch': {
        const [query, into] = args as [ArtifactQuery, string]
        return await fetchArtifacts(
          this.artifactContext(assignment, dir, say),
          query,
          into,
        )
      }
      case 'tests': {
        const [format, paths] = args as [TestFormat, string | string[]]
        return await tests(
          this.artifactContext(assignment, dir, say),
          format,
          paths,
        )
      }
      default:
        throw new Error(`${method} is not available on this node yet`)
    }
  }

  /**
   * Keeps a log file as a run artifact when the stage can save artifacts:
   * also one of a tool that the stage's end stopped, which then has
   * `keepLogMs`. The stage's log says when it is not saved.
   */
  private keeper(
    assignment: StageAssignment,
    dir: string,
    say: (text: string) => void,
  ): ((name: string, file: string) => Promise<void>) | undefined {
    if (assignment.uploads == null) return undefined
    const tools = this.stageTools(assignment.key)
    const ended = tools.controller.signal
    return async (name, file): Promise<void> => {
      const copy = path.join(dir, '.mason-logs', path.basename(file))
      mkdirSync(path.dirname(copy), { recursive: true })
      copyFileSync(file, copy)
      tools.keeping++
      try {
        await save(
          this.artifactContext(assignment, dir, say, this.keepSignal(ended)),
          name,
          path.relative(dir, copy),
          { kind: 'file' },
        )
      } catch (error) {
        say(`The log ${name} was not saved: ${(error as Error).message}\n`)
        throw error
      } finally {
        tools.keeping--
      }
    }
  }

  /**
   * Aborts `keepLogMs` after the stage has ended, as `endTools` waits, and at
   * once when the worker stops: its link to the master is gone by then, and
   * the system gives it little time.
   */
  private keepSignal(ended: AbortSignal): AbortSignal {
    const end = new AbortController()
    const last = (): void => {
      setTimeout(
        () => end.abort(ended.reason),
        this.options.keepLogMs ?? KEEP_LOG_MS,
      ).unref()
    }
    if (ended.aborted) last()
    else ended.addEventListener('abort', last, { once: true })
    return AbortSignal.any([end.signal, this.scanAbort.signal])
  }

  /**
   * Waits for what a request needs while a log it has is not kept yet. The
   * stage's end ends that wait, and then waits for the log (`endTools`).
   */
  private unkept(key: string): <T>(work: Promise<T>) => Promise<T> {
    const tools = this.stageTools(key)
    const { signal } = tools.controller
    return async (work) => {
      let end = (): void => undefined
      tools.keeping++
      try {
        return await Promise.race([
          work,
          new Promise<never>((_resolve, reject) => {
            end = (): void => reject(signal.reason as Error)
            if (signal.aborted) end()
            else signal.addEventListener('abort', end, { once: true })
          }),
        ])
      } finally {
        signal.removeEventListener('abort', end)
        tools.keeping--
      }
    }
  }

  private appleContext(
    assignment: StageAssignment,
    dir: string,
    say: (text: string) => void,
  ): ArchiveContext {
    const prepared = this.prepared.get(assignment.key)?.apple
    if (prepared == null)
      throw new Error('This stage declared no Apple signing')
    const scratch = path.join(this.stageDir(assignment.key), 'apple')
    mkdirSync(scratch, { recursive: true, mode: 0o700 })
    const keep = this.keeper(assignment, dir, say)
    return {
      dir,
      scratch,
      signing: prepared.signing,
      keychain: prepared.keychain,
      exportOptions: prepared.exportOptions,
      exec: this.appleExec(assignment),
      log: say,
      unkept: this.unkept(assignment.key),
      ended: this.stageTools(assignment.key).controller.signal,
      entitlements: async (values, options) =>
        await this.request('apple.entitlements', {
          key: assignment.key,
          token: assignment.token,
          entitlements: values,
          ...(options?.failed === true ? { failed: true } : {}),
          ...(options?.before === true ? { before: true } : {}),
        }),
      reinstall: (profiles): void => {
        removeProfiles(prepared.profiles)
        prepared.signing = { ...prepared.signing, profiles }
        prepared.profiles = installProfiles(prepared.signing, this.options.home)
        this.journal.setSigning(assignment.key, {
          keychain: prepared.keychain,
          profiles: prepared.profiles,
        })
        writeFileSync(prepared.exportOptions, exportOptions(prepared.signing))
      },
      ...(keep == null ? {} : { keep }),
    }
  }

  /**
   * Runs the Apple steps' tools (xcodebuild, xcrun) with the stage's
   * environment under the call's own, so build phases see the stage's tools
   * and Xcode as `ctx.sh` does.
   */
  private appleExec(assignment: StageAssignment): Exec {
    const exec = this.options.appleExec ?? spawnExec
    return async (file, args, options) => {
      const tools = this.stageTools(assignment.key)
      const running = exec(file, args, {
        ...options,
        env: { ...this.stageEnvironment(assignment), ...options.env },
        signal: tools.controller.signal,
      })
      tools.running.add(running)
      try {
        return await running
      } finally {
        tools.running.delete(running)
      }
    }
  }

  /** Aborts when the stage is cancelled or the worker stops. */
  private cancelSignal(key: string): AbortSignal {
    return this.controllers.get(key)?.signal ?? new AbortController().signal
  }

  /** What a stage's requests run in the worker itself, which its end stops. */
  private stageTools(key: string): {
    controller: AbortController
    running: Set<Promise<unknown>>
    archives: Set<Promise<unknown>>
    keeping: number
    since: number
  } {
    let tools = this.tools.get(key)
    if (tools == null) {
      tools = {
        controller: new AbortController(),
        running: new Set(),
        archives: new Set(),
        keeping: 0,
        since: Date.now(),
      }
      this.tools.set(key, tools)
    }
    return tools
  }

  /**
   * Stops the tools a stage's requests started and waits until they are
   * gone, and until an archive one of them stopped has saved its log, or has
   * said in the stage's log that it did not. The aborted entry stays until
   * `releaseStage`, so a request still finishing cannot start another.
   */
  private async endTools(key: string): Promise<void> {
    const tools = this.tools.get(key)
    if (tools == null) return
    // Read before the abort ends them.
    const unkept = tools.running.size > 0 || tools.keeping > 0
    tools.controller.abort(new Error('The stage has ended'))
    await Promise.allSettled([...tools.running])
    // An archive with no tool and no log under way has nothing to save.
    if (tools.archives.size === 0 || !unkept) return
    // A second more than the log has, for its last line.
    const waited = new AbortController()
    await Promise.race([
      Promise.allSettled([...tools.archives]),
      sleep((this.options.keepLogMs ?? KEEP_LOG_MS) + 1000, undefined, {
        signal: waited.signal,
      }).catch(() => undefined),
    ])
    waited.abort()
    tools.archives.clear()
  }

  /**
   * Removes the private directory of every stage this worker is not running,
   * `ending` included: what a failed removal, a stage that stopped before
   * its function ran, or a restart left behind.
   */
  private async sweepStageDirs(ending?: string): Promise<void> {
    const tmp = this.path('tmp')
    if (!existsSync(tmp)) return
    const live = new Set(
      [...this.controllers.keys()]
        .filter((key) => key !== ending)
        .map((key) => path.basename(this.stageDir(key))),
    )
    for (const name of readdirSync(tmp))
      if (name.startsWith('stage-') && !live.has(name))
        await removePrivateDir(path.join(tmp, name), (text) =>
          this.options.log?.(text.trimEnd()),
        )
  }

  private distributeContext(
    assignment: StageAssignment,
    dir: string,
    say: (text: string) => void,
  ): DistributeContext {
    if (this.prepared.get(assignment.key)?.apple == null)
      throw new Error('This stage declared no Apple signing')
    const scratch = path.join(this.stageDir(assignment.key), 'apple')
    mkdirSync(scratch, { recursive: true, mode: 0o700 })
    const keep = this.keeper(assignment, dir, say)
    return {
      dir,
      scratch,
      request: async <T>(
        method: string,
        params: Record<string, unknown>,
      ): Promise<T> =>
        await this.request<T>(
          method,
          { ...params, key: assignment.key, token: assignment.token },
          5 * 60_000,
        ),
      connected: async (): Promise<void> => {
        const controller = this.controllers.get(assignment.key)
        await this.connected(controller?.signal ?? new AbortController().signal)
      },
      exec: this.appleExec(assignment),
      log: say,
      ...(keep == null ? {} : { keep }),
      ...(this.options.appleFetch == null
        ? {}
        : { fetch: this.options.appleFetch }),
      ...(this.options.applePollMs == null
        ? {}
        : { pollMs: this.options.applePollMs }),
    }
  }

  private artifactContext(
    assignment: StageAssignment,
    dir: string,
    say: (text: string) => void,
    // A stage that passed its timeout has ended, and is not cancelled.
    signal = AbortSignal.any([
      this.cancelSignal(assignment.key),
      this.stageTools(assignment.key).controller.signal,
    ]),
  ): ArtifactContext {
    return {
      assignment,
      dir,
      signal,
      scratch: this.path('tmp', 'artifacts'),
      request: async <T>(method: string, params: unknown): Promise<T> =>
        await this.request<T>(method, params, 5 * 60_000),
      stream: (method: string, params: unknown): Stream => {
        const link = this.options.link()
        if (link == null || link.closed)
          throw new LinkError('The master is not connected', 'closed')
        return link.openStream(method, params)
      },
      connected: async (): Promise<void> => await this.connected(signal),
      journal: (kind, data): void => {
        this.journal.append(assignment.key, kind, data)
      },
      select,
      log: say,
    }
  }

  private cacheFile(project: string, key: string): string {
    return this.path(
      'caches',
      project,
      `${createHash('sha256').update(key).digest('hex')}.tar.gz`,
    )
  }

  private async restoreCache(
    project: string,
    key: string,
    dir: string,
  ): Promise<boolean> {
    const file = this.cacheFile(project, key)
    if (!existsSync(file)) return false
    await unpack(file, dir)
    return true
  }

  private async saveCache(
    project: string,
    key: string,
    paths: string[],
    dir: string,
  ): Promise<void> {
    const files = await select(
      dir,
      paths
        .map((entry) =>
          entry.includes('*') ? entry : `${entry.replace(/\/$/, '')}/**`,
        )
        .concat(paths),
    )
    if (files.length === 0) return
    const file = this.cacheFile(project, key)
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    await pack(dir, files, `${file}.part`)
    rmSync(file, { force: true })
    const { renameSync } = await import('node:fs')
    renameSync(`${file}.part`, file)
  }

  /** Streams a stash to the master; resolves when the master has stored it. */
  private async upload(
    key: string,
    token: string,
    name: string,
    file: string,
  ): Promise<void> {
    const link = this.options.link()
    if (link == null)
      throw new LinkError('The master is not connected', 'closed')
    const stream = link.openStream('stash.put', { key, token, name })
    const done = new Promise<void>((resolve, reject) => {
      stream.once('end', () => {
        resolve()
      })
      stream.once('abort', (reason: string) => {
        reject(new Error(`Stash ${name}: ${reason}`))
      })
    })
    done.catch(() => undefined)
    try {
      for await (const chunk of createReadStream(file))
        await stream.write(chunk as Buffer)
      stream.end()
      await done
    } catch (error) {
      // A dropped link is retried later; anything else is the master refusing the stash.
      if (link.closed)
        throw new LinkError('The master is not connected', 'closed')
      const reason = await Promise.race([
        done.then(
          () => error,
          (refused: unknown) => refused,
        ),
        new Promise<unknown>((resolve) =>
          setTimeout(() => resolve(error), 1000),
        ),
      ])
      throw reason instanceof Error ? reason : new Error(String(reason))
    }
    this.journal.uploaded(key, name)
  }

  /**
   * Fetches a stash of the run from the master into the local stash
   * directory, once per stash however many stages of the run on this node
   * ask for it at the same time: a second caller waits for the first.
   */
  private async download(
    assignment: StageAssignment,
    name: string,
    say: (text: string) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const target = this.path('stashes', assignment.job, `${name}.tar`)
    if (existsSync(target)) return
    const running = this.downloads.get(target)
    if (running != null) {
      try {
        await running
        return
      } catch (error) {
        // The other stage's transfer failed or was cancelled: this one tries for itself.
        if (signal.aborted) throw error
        return await this.download(assignment, name, say, signal)
      }
    }
    const fetching = this.fetchStash(assignment, name, target, say, signal)
    this.downloads.set(target, fetching)
    try {
      await fetching
    } finally {
      this.downloads.delete(target)
    }
  }

  /**
   * One stash's transfer. A link that drops part way is waited for, up to
   * the grace period, and the stash continues from the bytes already here,
   * hashed as they arrive; the whole file is then checked against the
   * master's size and digest, and read once more from the start if it does
   * not match. A master that predates `stash.stat` sends it again from the
   * start after a drop instead.
   */
  private async fetchStash(
    assignment: StageAssignment,
    name: string,
    target: string,
    say: (text: string) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const ticket = { key: assignment.key, token: assignment.token, name }
    let held: { size: number; sha256: string } | undefined
    for (;;)
      try {
        held = await this.request<{ size: number; sha256: string }>(
          'stash.stat',
          ticket,
        )
        break
      } catch (error) {
        if (!(error instanceof LinkError)) throw error
        // An older master: no offsets, so a dropped stash starts again.
        if (error.code === 'not_allowed') break
        if (error.code !== 'closed')
          throw new Error(`Stash ${name}: ${error.message}`)
        say(`The master is unreachable; waiting to unstash ${name}\n`)
        await this.reconnected(signal)
      }
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    const partial = `${target}.part`
    let offset = 0
    let hash = createHash('sha256')
    let retried = false
    rmSync(partial, { force: true })
    for (;;) {
      const link = await this.reconnected(signal)
      const out = createWriteStream(partial, {
        mode: 0o600,
        flags: offset > 0 ? 'a' : 'w',
      })
      out.on('error', () => undefined)
      const stream = link.openStream('stash.get', {
        ...ticket,
        ...(held == null || offset === 0 ? {} : { offset }),
      })
      const reason = await new Promise<string | undefined>((resolve) => {
        stream.on('data', (chunk: Buffer) => {
          hash.update(chunk)
          offset += chunk.length
          out.write(chunk)
        })
        stream.once('end', () => {
          stream.end()
          resolve(undefined)
        })
        stream.once('abort', (why: string) => resolve(why))
      })
      // What arrived is on disk before the next attempt continues from it.
      await new Promise<void>((resolve) => out.end(resolve))
      const kept = existsSync(partial) ? lstatSync(partial).size : -1
      if (reason != null && !link.closed) {
        rmSync(partial, { force: true })
        throw new Error(`Stash ${name}: ${reason}`)
      }
      if (reason != null) {
        // An older master sends it all again; the bytes here go.
        if (held == null || kept !== offset) {
          offset = 0
          hash = createHash('sha256')
        }
        say(
          `The link to the master dropped while unstashing ${name}${held == null ? '' : ` at ${offset} of ${held.size} bytes`}; ${offset === 0 ? 'starting it again' : 'resuming'} once it is back\n`,
        )
        continue
      }
      if (held == null) break
      if (kept === held.size && hash.digest('hex') === held.sha256) break
      const why = `Stash ${name} does not match the master's copy (${kept} of ${held.size} bytes)`
      if (retried) {
        rmSync(partial, { force: true })
        throw new Error(why)
      }
      // Once more from the start before the stage fails.
      retried = true
      offset = 0
      hash = createHash('sha256')
      say(`${why}; reading it again\n`)
    }
    const { renameSync } = await import('node:fs')
    renameSync(partial, target)
  }

  flushSoon(): void {
    if (this.flushing != null) {
      this.again = true
      return
    }
    this.flushing = this.flush()
      .catch(() => undefined)
      .finally(() => {
        this.flushing = undefined
        if (this.again && !this.stopped) {
          this.again = false
          this.flushSoon()
        }
      })
  }

  /** Sends unacknowledged records, pending stashes and finished results, in that order per run. */
  private async flush(): Promise<void> {
    for (const entry of this.journal.runs()) {
      if (this.options.link() == null) return
      if (entry.status === 'reported') continue
      const token = (entry.assignment as { token: string }).token
      for (;;) {
        const records = this.journal.pending(entry.key)
        if (records.length === 0) break
        const answer = await this.request<{ acked: number }>('stage.report', {
          key: entry.key,
          token,
          records,
        })
        this.journal.acknowledge(entry.key, answer.acked)
        if (answer.acked < records[records.length - 1]!.seq) break
      }
      if (entry.status !== 'finished') continue
      for (const upload of this.journal.uploads(entry.key))
        try {
          await this.upload(entry.key, token, upload.name, upload.file)
        } catch (error) {
          if (error instanceof LinkError && error.code === 'closed') throw error
          // A refused stash is not retried; the stages that unstash it fail.
          this.journal.uploaded(entry.key, upload.name)
        }
      if (this.journal.pending(entry.key, 1).length > 0) continue
      await this.request('stage.result', {
        key: entry.key,
        token,
        report: entry.result,
      })
      this.journal.reported(entry.key)
      rmSync(this.path('logs', `${safe(entry.key)}.log`), { force: true })
    }
  }

  /** Removes a finished job's local stashes. */
  forgetJob(job: string): void {
    if (/^[A-Za-z0-9-]{1,64}$/.test(job))
      rmSync(this.path('stashes', job), { recursive: true, force: true })
  }
}
