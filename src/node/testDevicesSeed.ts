import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { SeedDevice, TestDevicesSeed } from '../shared/api/testDevices.js'
import { readPrivate } from './dataDir.js'

/** `<data>/test-devices/`: the node's configuration state, made at the first boot of this release. */
export const testDevicesDir = (data: string): string =>
  path.join(data, 'test-devices')
/** `<data>/test-devices/seed.json`: what the first boot read of the machine's maestro-d sharing. */
export const seedPath = (data: string): string =>
  path.join(testDevicesDir(data), 'seed.json')
/** Written at removal: a node paired again later is not seeded twice from the same machine. */
export const removedMarker = (data: string): string =>
  path.join(data, 'test-devices-removed')

/** maestro-d's launchd label for the default hub (`ServiceLabel`). */
export const SERVICE_LABEL = 'app.edge.maestro-d.hub'

/**
 * The launchd label maestro-d gives the hub service of a home, as its
 * `serviceLabel` does: the plain label for `<HOME>/.maestro-d`, else one
 * suffixed with the home's name and a hash of its path, so a scratch home
 * never names the machine's own hub.
 */
export function serviceLabel(home: string, userHome: string): string {
  const clean = path.resolve(home)
  if (clean === path.join(path.resolve(userHome), '.maestro-d'))
    return SERVICE_LABEL
  const part = path
    .basename(clean)
    .replace(/[^A-Za-z0-9-]/g, '-')
    .replace(/^-+|-+$/g, '')
  const sum = createHash('sha256').update(clean).digest('hex').slice(0, 8)
  return `${SERVICE_LABEL}.${part}-${sum}`
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value)

/** The start arguments a hub recorded in its `daemon.json`, if it is a hub's. */
function daemonStartArgs(file: string, hub: boolean): string[] | undefined {
  const info = readJson(file)
  if (!isObject(info) || !Array.isArray(info.startArgs)) return undefined
  if (hub && (typeof info.hub !== 'string' || info.hub === '')) return undefined
  return info.startArgs.filter((arg): arg is string => typeof arg === 'string')
}

const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}
const xmlText = (text: string): string =>
  text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, entity: string) =>
    entity.startsWith('#x') || entity.startsWith('#X')
      ? String.fromCodePoint(parseInt(entity.slice(2), 16))
      : entity.startsWith('#')
        ? String.fromCodePoint(Number(entity.slice(1)))
        : (XML_ENTITIES[entity] ?? whole),
  )

/**
 * A LaunchAgent plist's `ProgramArguments` (its first entry, the program,
 * dropped) and `EnvironmentVariables`, read from the XML text.
 */
export function plistArguments(
  xml: string,
): { args: string[]; env: Record<string, string> } | undefined {
  const program =
    /<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml)
  if (program == null) return undefined
  const args = [...program[1]!.matchAll(/<string>([\s\S]*?)<\/string>/g)].map(
    (match) => xmlText(match[1]!),
  )
  const env: Record<string, string> = {}
  const dict =
    /<key>\s*EnvironmentVariables\s*<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(
      xml,
    )
  if (dict != null)
    for (const match of dict[1]!.matchAll(
      /<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g,
    ))
      env[xmlText(match[1]!.trim())] = xmlText(match[2]!)
  return { args: args.slice(1), env }
}

/** What a hub's start arguments shared and named. */
interface HubFlags {
  shared: string[]
  leaseMax: Map<string, number>
  config?: string
  networkConfig?: string
  skipped: string[]
}

/** A duration as maestro-d's `--lease-max` reads it: `8h`, `90m`, `1h30m`, `1500ms`, or seconds. */
export function durationSeconds(text: string): number | undefined {
  const value = text.trim()
  if (/^\d+$/.test(value)) return Number(value)
  // `ms` before `m`, as Go's time.ParseDuration reads the units.
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g
  let total = 0
  let used = 0
  for (const match of value.matchAll(re)) {
    used += match[0].length
    const n = Number(match[1])
    total +=
      match[2] === 'h'
        ? n * 3600
        : match[2] === 'm'
          ? n * 60
          : match[2] === 's'
            ? n
            : n / 1000
  }
  if (used !== value.length || used === 0) return undefined
  return Math.round(total)
}

/** The flags of a hub's start arguments that decide what it shared. */
export function hubFlags(args: string[]): HubFlags {
  const flags: HubFlags = { shared: [], leaseMax: new Map(), skipped: [] }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const eq = arg.indexOf('=')
    const name = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg
    const takes = [
      '--share-device',
      '--share-tv',
      '--lease-max',
      '--config',
      '--network-config',
      '--reservation-lead',
    ].includes(name)
    let value: string | undefined
    if (takes) {
      if (eq > 0 && arg.startsWith('--')) value = arg.slice(eq + 1)
      else {
        value = args[i + 1]
        i++
      }
      if (value == null) continue
    }
    switch (name) {
      case '--share-device':
      case '--share-tv':
        if (!flags.shared.includes(value!)) flags.shared.push(value!)
        break
      case '--lease-max': {
        const at = value!.lastIndexOf('=')
        if (at <= 0) {
          flags.skipped.push(`--lease-max ${value}`)
          break
        }
        const seconds = durationSeconds(value!.slice(at + 1))
        if (seconds != null) flags.leaseMax.set(value!.slice(0, at), seconds)
        break
      }
      case '--config':
        flags.config = value
        break
      case '--network-config':
        flags.networkConfig = value
        break
      case '--reservation-lead':
        flags.skipped.push(`--reservation-lead ${value}`)
        break
      case '--allow-remote-shell':
        flags.skipped.push('--allow-remote-shell')
        break
    }
  }
  return flags
}

/** The hub's start arguments and environment, from the first place that has them. */
function hubStart(
  home: string,
  userHome: string,
): { args: string[]; env: Record<string, string> } | undefined {
  // A released 3.4.x hub: <home>/run/<daemon>/daemon.json with its hub field, run/hub first.
  const runRoot = path.join(home, 'run')
  if (existsSync(runRoot)) {
    let names: string[] = []
    try {
      names = readdirSync(runRoot).sort()
    } catch {
      names = []
    }
    for (const name of ['hub', ...names.filter((n) => n !== 'hub')]) {
      const args = daemonStartArgs(
        path.join(runRoot, name, 'daemon.json'),
        true,
      )
      if (args != null) return { args, env: {} }
    }
  }
  // A 4.0 maestro-d-hub: <home>/hub/run/daemon.json.
  const args = daemonStartArgs(
    path.join(home, 'hub', 'run', 'daemon.json'),
    false,
  )
  if (args != null) return { args, env: {} }
  // The hub's service, as it was installed for this home.
  const plist = path.join(
    userHome,
    'Library',
    'LaunchAgents',
    `${serviceLabel(home, userHome)}.plist`,
  )
  if (existsSync(plist))
    try {
      return plistArguments(readFileSync(plist, 'utf8'))
    } catch {
      return undefined
    }
  return undefined
}

/**
 * The devices this machine's maestro-d hub shared before the upgrade,
 * read once at the first boot of this release; nothing is changed there.
 * A node of a Mason from before this release (`<data>/engine` without
 * `<data>/test-devices`) shared every local device. Otherwise the hub's
 * start arguments (its `daemon.json`, else its LaunchAgent plist) name
 * `--share-device`, `--share-tv`, per-device `--lease-max` and its config
 * file, whose `hubDevices` it shared too. The traffic-shaping calls that
 * file or an older `network.json` gives a shared device are not taken;
 * `skipped` names the device. With nothing found the seed shares nothing.
 */
export function readMaestroDSharing(
  env: NodeJS.ProcessEnv,
  data: string,
): TestDevicesSeed {
  const empty: TestDevicesSeed = {
    source: 'none',
    shareLocal: false,
    devices: [],
    installAppHosts: [],
    skipped: [],
  }
  if (existsSync(path.join(data, 'engine')))
    return { ...empty, source: 'mason', shareLocal: true }
  const userHome = env.HOME != null && env.HOME !== '' ? env.HOME : homedir()
  const home =
    env.MAESTRO_D_HOME != null && env.MAESTRO_D_HOME !== ''
      ? env.MAESTRO_D_HOME
      : path.join(userHome, '.maestro-d')
  if (!existsSync(home)) return empty
  const start = hubStart(home, userHome)
  const flags = hubFlags(start?.args ?? [])
  const resolve = (file: string): string =>
    path.isAbsolute(file) ? file : path.join(home, file)
  const configFile =
    flags.config ??
    start?.env.MAESTRO_D_CONFIG ??
    path.join(home, 'config.json')
  const devices = new Map<string, SeedDevice>()
  const installAppHosts: string[] = []
  const skipped = [...flags.skipped]
  const config = existsSync(resolve(configFile))
    ? readJson(resolve(configFile))
    : undefined
  if (isObject(config)) {
    for (const entry of Array.isArray(config.hubDevices)
      ? config.hubDevices
      : []) {
      if (!isObject(entry) || typeof entry.id !== 'string') continue
      const id = entry.id.trim()
      if (id === '') continue
      if (entry.trafficShaping != null) skipped.push(`trafficShaping of ${id}`)
      devices.set(id, {
        id,
        ...(typeof entry.description === 'string' &&
        entry.description.trim() !== ''
          ? { description: entry.description.trim() }
          : {}),
        ...(isObject(entry.capabilities)
          ? { capabilities: entry.capabilities }
          : {}),
        ...(typeof entry.leaseMax === 'string' &&
        durationSeconds(entry.leaseMax) != null
          ? { leaseMaxSeconds: durationSeconds(entry.leaseMax)! }
          : {}),
      })
    }
    const install = config.installApp
    if (isObject(install) && Array.isArray(install.allowHosts))
      for (const host of install.allowHosts)
        if (typeof host === 'string') installAppHosts.push(host)
    if (config.ai != null) skipped.push('ai')
  }
  for (const id of flags.shared) if (!devices.has(id)) devices.set(id, { id })
  if (config == null) {
    // An older network.json carries shaping calls only, which are not taken.
    const network = readJson(
      resolve(
        flags.networkConfig ??
          start?.env.MAESTRO_D_NETWORK_CONFIG ??
          path.join(home, 'network.json'),
      ),
    )
    if (isObject(network) && isObject(network.devices))
      for (const id of Object.keys(network.devices))
        if (devices.has(id)) skipped.push(`trafficShaping of ${id}`)
  }
  for (const [id, seconds] of flags.leaseMax) {
    const device = devices.get(id)
    if (device != null) device.leaseMaxSeconds = seconds
  }
  if (devices.size === 0 && start == null && config == null) return empty
  return {
    source:
      devices.size === 0 && installAppHosts.length === 0 ? 'none' : 'maestro-d',
    shareLocal: false,
    devices: [...devices.values()],
    installAppHosts: [...new Set(installAppHosts)],
    skipped,
  }
}

/**
 * Records the seed at a node's first start of this release, before its
 * engine is spawned: it reads the machine's maestro-d sharing, writes it
 * to `<data>/test-devices.tmp/seed.json` and renames the directory to
 * `<data>/test-devices/`. A later start, or a node removed before, reads
 * nothing; a crash before the rename leaves a `.tmp` that is read again.
 */
export function recordSeed(data: string, env: NodeJS.ProcessEnv): void {
  const dir = testDevicesDir(data)
  if (existsSync(dir) || existsSync(removedMarker(data))) return
  const tmp = `${dir}.tmp`
  rmSync(tmp, { recursive: true, force: true })
  const seed = readMaestroDSharing(env, data)
  mkdirSync(tmp, { mode: 0o700 })
  writeFileSync(path.join(tmp, 'seed.json'), JSON.stringify(seed) + '\n', {
    mode: 0o600,
  })
  renameSync(tmp, dir)
}

/** The recorded seed, if the first boot recorded one. */
export function readSeed(data: string): TestDevicesSeed | undefined {
  const file = seedPath(data)
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readPrivate(file)) as TestDevicesSeed
  } catch {
    return undefined
  }
}

/**
 * Takes the traffic-shaping calls Mason 2.19 recorded out of the seed (they
 * may hold a credential written as is) and names each such device in
 * `skipped`, which the master logs when it adopts the seed. Answers the
 * devices' ids.
 */
export function retireSeedShaping(data: string): string[] {
  const seed = readSeed(data)
  const custom = (seed?.devices ?? [])
    .filter((device) => 'shaping' in device)
    .map((device) => device.id)
  if (seed == null || custom.length === 0) return []
  const file = seedPath(data)
  const text = JSON.stringify({
    ...seed,
    devices: seed.devices.map((device) => ({ ...device, shaping: undefined })),
    skipped: [
      ...seed.skipped,
      ...custom.map((id) => `trafficShaping of ${id}`),
    ],
  })
  const tmp = `${file}.tmp`
  rmSync(tmp, { force: true })
  writeFileSync(tmp, text + '\n', { mode: 0o600 })
  renameSync(tmp, file)
  return custom
}

/** Whether a path is a directory, for an adb path that names one. */
export function isDirectory(file: string): boolean {
  try {
    return statSync(file).isDirectory()
  } catch {
    return false
  }
}
