import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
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
  COMPUTER_DEVICE,
  type DeviceShaping,
  type DiscoveredDevice,
  type PushedDevice,
  type PushedEngine,
  type SeedDevice,
  type TestDevicesConfig,
  type TestDevicesSeed,
  type TestDevicesSeedAnswer,
} from '../shared/api/testDevices.js'
import type { EngineSupervisor } from './engine.js'
import {
  isDirectory,
  readSeed,
  removedMarker,
  testDevicesDir,
} from './testDevicesSeed.js'

/** How often the node reads its engine's devices for its discovery report. */
export const DISCOVERY_MS = 5000
/** How long a READY waits for the engine's first devices, for a node that shared every local one. */
export const FIRST_LISTING_MS = 15_000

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
  private poll: NodeJS.Timeout | undefined
  private stopped = false
  private applying: Promise<unknown> = Promise.resolve()
  private readyWaiters: Array<() => void> = []
  constructor(
    private readonly options: {
      /** The node's data directory. */
      dir: string
      engine: () => EngineSupervisor | undefined
      /** Sends a discovery report to the master; false while it cannot (the link is down). */
      report: (devices: DiscoveredDevice[]) => boolean
      log: (line: string) => void
      discoveryMs?: number
      firstListingMs?: number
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
      },
      events: {},
      streams: {},
    }
  }

  /**
   * At masond's start, before the engine is spawned: the adb path's
   * directory goes first on its `PATH`, and `config.json` is rewritten
   * from `state.json` when they differ (a local edit does not stick).
   */
  start(): void {
    const engine = this.options.engine()
    if (engine == null || this.state == null) return
    engine.setPathPrefix(adbDirectory(this.state.adbPath), false)
    this.rewriteConfig()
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
    // A new adb path restarts the engine once with its directory first on PATH.
    if (adbDirectory(previous?.adbPath) !== adbDirectory(state.adbPath))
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
    const listed = asMaybe(asObject({ devices: asArray(asUnknown) }))(
      JSON.parse(body) as unknown,
    )?.devices
    if (listed == null) return undefined
    return ownDevices(listed, engine.name)
  }

  /** Reports the engine's devices when they changed (or always, at link up). */
  private async discover(force: boolean): Promise<void> {
    if (this.stopped) return
    const devices = await this.ownDevices()
    if (devices == null) return
    const text = JSON.stringify(devices)
    if (!force && text === this.lastReport) return
    if (this.options.report(devices)) this.lastReport = text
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

  /** At the first READY with no configuration applied: the seed, as revision 0. */
  private async applySeed(): Promise<void> {
    const seed = readSeed(this.options.dir)
    if (seed == null) return
    let own = (await this.ownDevices()) ?? []
    if (seed.shareLocal) {
      const deadline =
        Date.now() + (this.options.firstListingMs ?? FIRST_LISTING_MS)
      while (own.length === 0 && Date.now() < deadline && !this.stopped) {
        await new Promise((resolve) => setTimeout(resolve, 500))
        own = (await this.ownDevices()) ?? []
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
      ...(lease == null ? {} : { lease }),
      ...(reservations.length === 0 ? {} : { reservations }),
    })
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}
