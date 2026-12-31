import { randomBytes } from 'node:crypto'
import { LinkError } from '../../link/link.js'
import { createCertificate, certificateHash } from '../../node/certificate.js'
import type { MasterDatabase } from '../database.js'
import type { NodeRegistry } from '../nodes.js'
import type { SettingsArea, SettingValue } from '../settings.js'
import type { Duplex } from 'node:stream'
import type { CloudAccount, CloudProviderName } from './accounts.js'
import { NoMac, type NoMacOptions } from './nomac.js'
import {
  HOST_ACCOUNT,
  hostOf,
  localSize,
  poolTag,
  poolVmName,
  VmHostProvider,
} from './vmhost.js'
import type { RemoteVmHost } from '../vmhosts.js'
import type { ProxmoxFacts, VmHostFacts } from '../../shared/api/vmHosts.js'
import {
  BROWSERS_TYPE,
  BUILDER_LABEL,
  TESTER_LABEL,
  CLOUD_TYPE,
  ON_PREM_TYPE,
  type PoolBrowserProbe,
  type PoolMachineRole,
} from '../../shared/api/nodes.js'
import {
  BROWSER_COUNT_MAX,
  BROWSER_SET_FEATURES,
  BROWSER_SETS,
  type BrowserCounts,
  type BrowserProbe,
  type BrowserSet,
} from '../../shared/api/testDevices.js'
import {
  effectiveCounts,
  END_OF_LIFE_MS,
  featureNames,
  featuresOf,
  probeWarnings,
  servingCount,
  setNames,
  supportedSets,
  takeBrowsers,
} from '../nodeBrowsers.js'
import { imageById, imageMinimums } from '../../vmhost/images.js'
import { madeBy, readMade, type MadeWith } from './madeWith.js'
import { poolCap } from './poolCap.js'
import { PoolRoom, type PoolCount } from './poolRoom.js'
import type { TesterPool } from '../machines/providers.js'
import {
  DigitalOcean,
  isTransient,
  MachineFailed,
  ProviderError,
  SNAPSHOT_GB_MONTH,
  type Catalog,
  type CloudProvider,
  type MachineSpec,
  type ProviderMachine,
  type SizeFacts,
} from './digitalocean.js'
import { SETUP_LABEL } from '../../pipeline/graph.js'
import type { NodeSelector } from '../../../types/mason/index.js'
import {
  NoFreeAddress,
  type HostAddresses,
  type LeaseHolder,
  type LeaseReleaseVia,
} from '../addresses/hostAddresses.js'
import { asDeviceFarmSetting, type DeviceFarmSetting } from './deviceFarm.js'
import { compareSemver } from '../../release/install.js'
import {
  budgetSpent,
  budgetUnreadable,
  hoursWithin,
  monthEnd,
  monthStart,
  type CloudSpend,
  type ChargedRow,
  type SpendOptions,
  type SpendSource,
} from '../machines/spend.js'
import {
  budgetLevel,
  budgetSummary,
  budgetWarning,
  earlyEnd,
  type BudgetLevel,
} from '../machines/budgetWarning.js'
import { TESTER_SETTINGS } from './testerLimits.js'

/**
 * When a tester pool's test machines are retired. A pool that serves none
 * has none of them, and one of macOS machines, which have no monitor, only
 * the hours.
 */
export interface TesterSettings {
  /** Idle for this long: no SSH traffic, and both limits below held. */
  testerIdleMinutes?: number
  /** Up for this long, used or not. */
  testerMaxHours?: number
  /** Idle is an average CPU below this, in percent of the whole machine. */
  testerCpuPercent?: number
  /** Idle is sending less than this, in kilobits a second. */
  testerSentKbps?: number
}

const TESTER_FIELDS = Object.keys(TESTER_SETTINGS) as Array<
  keyof TesterSettings
>

/** The defaults, which also judge a machine that no pool sets limits for. */
export const TESTER_DEFAULTS = Object.fromEntries(
  TESTER_FIELDS.map((field) => [field, TESTER_SETTINGS[field].fallback]),
) as Required<TesterSettings>

/**
 * A pool's tester settings, each left out at its default, so one stored
 * before they existed has them; undefined for a pool that serves no test
 * machines.
 */
export function testerSettings(pool: PoolSetting): TesterSettings | undefined {
  if (!servesTests(pool)) return undefined
  const fields: Array<keyof TesterSettings> = poolMakesMacs(pool)
    ? ['testerMaxHours']
    : TESTER_FIELDS
  return Object.fromEntries(
    fields.map((field) => [field, pool[field] ?? TESTER_DEFAULTS[field]]),
  )
}

/** A checked pool with its tester settings: the body's, else the stored ones, else the defaults. */
function withTesterSettings(
  pool: PoolSetting,
  input: Record<string, unknown>,
  stored: PoolSetting | undefined,
): PoolSetting {
  const out = { ...pool }
  for (const field of TESTER_FIELDS) delete out[field]
  const settings = testerSettings(out)
  for (const field of TESTER_FIELDS) {
    const given = input[field]
    if (given == null) continue
    if (settings == null)
      throw new Error(`pool.${field} is for a pool labelled tester`)
    if (settings[field] == null)
      throw new Error(
        `a macOS pool's test machines have no monitor; ${field} does not apply`,
      )
    const { min, max } = TESTER_SETTINGS[field]
    const tenths = 'tenths' in TESTER_SETTINGS[field]
    if (
      typeof given !== 'number' ||
      !(given >= min && given <= max) ||
      (tenths
        ? Number(given.toFixed(1)) !== given
        : !Number.isSafeInteger(given))
    )
      throw new Error(
        `pool.${field} is a ${tenths ? 'number' : 'whole number'} from ${min} to ${max}${tenths ? ', with at most one decimal' : ''}`,
      )
    settings[field] = given
  }
  if (settings == null) return out
  for (const field of TESTER_FIELDS)
    if (settings[field] != null && input[field] == null)
      settings[field] = stored?.[field] ?? settings[field]
  return { ...out, ...settings }
}

/** One pool: machines of one node type, made on demand and reused like in-house computers. */
export interface PoolSetting extends TesterSettings {
  name: string
  /** The node type its machines serve. */
  type: string
  /** The cloud account its machines are made in, or `host:<fingerprint>` for a VM host's. */
  account: string
  provider: 'digitalocean' | 'nomac' | 'tart' | 'proxmox'
  region: string
  size: string
  /** The base image a machine starts from when the pool has no snapshot. */
  image: string
  labels: string[]
  maxNodes: number
  slots: number
  ttlMinutes: number
  maxHoursPerNode: number
  /** A VM host pool's vCPUs, GB of memory and GB of disk; `size` spells them. */
  cpus?: number
  memoryGb?: number
  diskGb?: number
  /**
   * A Proxmox pool's: each machine leases one of its node's public
   * addresses for its life, behind the pool's inbound rules.
   */
  publicIp?: boolean
  /**
   * A browser pool's browsers per machine, by set: stored only when a
   * count is above 0. Its machines offer browsers and run no builds.
   */
  browsers?: BrowserCounts
}

/** Whether a pool is a browser pool: its machines offer browsers and run no builds. */
export const isBrowserPool = (pool: Pick<PoolSetting, 'browsers'>): boolean =>
  pool.browsers != null

/**
 * A pool body's `browsers`: every set's count, a missing set 0, each a
 * whole number from 0 to 16; none when every count is 0 (a build pool).
 */
function poolBrowsers(value: unknown): BrowserCounts | undefined {
  if (value == null) return undefined
  const sets = BROWSER_SETS.join(', ')
  if (typeof value !== 'object' || Array.isArray(value))
    throw new Error(`browsers is a count for each browser set: ${sets}`)
  const given = value as Record<string, unknown>
  for (const key of Object.keys(given))
    if (!(BROWSER_SETS as readonly string[]).includes(key))
      throw new Error(
        `browsers.${key} is not a browser set; the sets are ${sets}`,
      )
  const counts = {} as BrowserCounts
  for (const set of BROWSER_SETS) {
    const count = given[set] ?? 0
    if (
      typeof count !== 'number' ||
      !Number.isInteger(count) ||
      count < 0 ||
      count > BROWSER_COUNT_MAX
    )
      throw new Error(
        `browsers.${set} is a whole number from 0 to ${BROWSER_COUNT_MAX}`,
      )
    counts[set] = count
  }
  return BROWSER_SETS.some((set) => counts[set] > 0) ? counts : undefined
}

/**
 * Why a browser pool's probe record rules it out for a set its own counts
 * offer: its effective counts (an unsupported set's at 0) offer the set no
 * browser. Undefined when its counts do not offer the set, when it has no
 * record yet (it is tried), or when its effective counts still offer it.
 */
export function probeRuledOut(
  name: string,
  counts: BrowserCounts,
  supported: BrowserSet[] | undefined,
  set: BrowserSet,
): string | undefined {
  if (supported == null || servingCount(counts, set) === 0) return undefined
  const effective = effectiveCounts(counts, supported)
  if (servingCount(effective, set) > 0) return undefined
  if (supported.length === 0)
    return `The ${name} pool's machines found no browser`
  const offered = BROWSER_SETS.filter((other) => effective[other] > 0)
  if (offered.length > 0) {
    // Every offered set covers Generic, so the set lacks at least one feature.
    const has = featuresOf(offered)
    const lacks = BROWSER_SET_FEATURES[set].filter(
      (feature) => !has.includes(feature),
    )
    return `The ${name} pool's machines offer ${setNames(offered)} only (no ${featureNames(lacks)})`
  }
  // Every set it asks for needs a feature its machines' probe did not find.
  const asked = BROWSER_SETS.filter((other) => counts[other] > 0)
  const has = featuresOf(supported)
  const lacks = featuresOf(asked).filter((feature) => !has.includes(feature))
  return `The ${name} pool's machines offer no browsers: its ${setNames(asked)} browsers need ${featureNames(lacks)}, which its machines lack`
}

/** Per browser set, the leases waiting for one: all of them, and those allowed to start a paid machine. */
export type BrowserDemand = Partial<
  Record<BrowserSet, { waiting: number; paidWaiting: number }>
>

/** What a set's waiting leases wait for: the pool, and why. */
export interface BrowserDemandAnswer {
  pool: string
  reason: string
}

/** `Starting 1 <pool> machine`, `Starting <k> <pool> machines`. */
const startingText = (pool: string, machines: number): string =>
  `Starting ${machines} ${pool} machine${machines === 1 ? '' : 's'}`

/** A `pool_browser_probes` row: what a browser pool's machines last offered. */
interface ProbeRow {
  pool: string
  image: string
  size: string
  /** The supported sets, a JSON array. */
  supported: string
  browser: string | null
  at: number
}

/** A probe row as the listing shows it: only while it is of the pool's image and size. */
function probeRecord(
  pool: PoolSetting,
  row: ProbeRow | undefined,
): PoolBrowserProbe | undefined {
  if (row == null || row.image !== pool.image || row.size !== pool.size)
    return undefined
  let sets: unknown
  try {
    sets = JSON.parse(row.supported)
  } catch {
    sets = []
  }
  const supported = BROWSER_SETS.filter(
    (set) => Array.isArray(sets) && sets.includes(set),
  )
  return {
    supported,
    ...(row.browser == null ? {} : { browser: row.browser }),
    at: row.at,
  }
}

/** A pool shape with the body's browsers, whatever the stored pool had. */
function withBrowsers(
  pool: PoolSetting,
  browsers: BrowserCounts | undefined,
): PoolSetting {
  const rest = { ...pool }
  delete rest.browsers
  return browsers == null ? rest : { ...rest, browsers }
}

/** A VM host's name and last reported facts, by fingerprint. */
export type VmHostLookup = (
  fingerprint: string,
) => { name: string; facts: VmHostFacts } | undefined

export interface CloudSetting {
  /** Dollars per calendar month: the one cloud budget (pools, test machines, test storage, Device Farm). */
  monthlyBudget: number
  pools: PoolSetting[]
  /** The `aws` account that serves Device Farm, and each account's limits. */
  deviceFarm?: DeviceFarmSetting
}

const slug = /^[a-z0-9][a-z0-9-]{0,39}$/

/**
 * A pool on a Proxmox node: a template of Mason's, with cores and memory
 * no more than the node's other VMs leave and disk no more than its VM
 * storage has free. Proxmox VMs are Linux, never macOS.
 */
function proxmoxPool(
  hostName: string,
  facts: ProxmoxFacts,
  fingerprint: string,
  labels: string[],
  text: (field: string, pattern?: RegExp) => string,
  count: (field: string, fallback: number, min: number, max?: number) => number,
): PoolSetting {
  if (!facts.setUp)
    throw new Error(
      `${hostName} is not set up for Mason yet: run Set up Proxmox in Add a pool on ${hostName}, on the Cloud page, first`,
    )
  const image = text('image', /^\d{1,9}$/)
  const offer = facts.images.find((entry) => entry.id === image)
  if (offer == null)
    throw new Error(`pool.image: ${hostName} has no Mason template ${image}`)
  const minDisk = Math.max(10, Math.ceil(offer.minDiskGb / 10) * 10)
  const maxDisk = Math.floor(facts.freeDiskGb / 10) * 10
  const size = {
    cpus: count('cpus', Math.min(2, facts.maxCpus), 1, facts.maxCpus),
    memoryGb: count(
      'memoryGb',
      Math.min(2, facts.subscribableGb),
      1,
      facts.subscribableGb,
    ),
    diskGb: count('diskGb', minDisk, minDisk, maxDisk),
  }
  if (size.diskGb % 10 !== 0)
    throw new Error(
      `pool.diskGb is a multiple of 10 from ${minDisk} to ${maxDisk}`,
    )
  return {
    name: text('name', slug),
    type: text('type', slug),
    account: `${HOST_ACCOUNT}${fingerprint}`,
    provider: 'proxmox',
    region: 'local',
    size: localSize(size),
    image,
    labels,
    maxNodes: count('maxNodes', 1, 1, poolCap('proxmox', 'linux')),
    slots: count('slots', 1, 1, 64),
    ttlMinutes: count('ttlMinutes', 60, 1, 24 * 60),
    maxHoursPerNode: count('maxHoursPerNode', 24, 1, 24 * 30),
    ...size,
  }
}

/** The cloud providers' names, as a refusal names them. */
const PROVIDER_NAMES: Record<string, string> = {
  digitalocean: 'DigitalOcean',
  nomac: 'NoMac',
}

/**
 * A pool with its `publicIp` as asked: only a Proxmox pool takes it, on a
 * node with public addresses. A stored pool that has it keeps it after
 * its node's addresses are removed, so its edit saves; turning it off is
 * always allowed.
 */
function withPublicIp(
  pool: PoolSetting,
  wanted: boolean,
  stored: PoolSetting | undefined,
  hosts: VmHostLookup | undefined,
): PoolSetting {
  const rest = { ...pool }
  delete rest.publicIp
  if (!wanted) return rest
  if (pool.provider === 'tart')
    throw new Error('A Tart pool has no public addresses')
  if (pool.provider !== 'proxmox')
    throw new Error(
      `${PROVIDER_NAMES[pool.provider] ?? pool.provider} pool machines always have their own address`,
    )
  const kept = stored?.publicIp === true && stored.account === pool.account
  if (!kept) {
    const fingerprint = hostOf(pool.account)!
    const host = hosts?.(fingerprint)
    if (
      host?.facts.backend !== 'proxmox' ||
      (host.facts.wan?.addresses.length ?? 0) === 0
    )
      throw new Error(`${host?.name ?? fingerprint} has no public addresses`)
  }
  return { ...rest, publicIp: true }
}

/**
 * A host pool whose host and machine shape are as stored: it keeps its
 * shape, whatever its host now has free or reports, and only the fields
 * that do not touch the host are checked again. A pool valid when saved
 * stays saveable after its host fills up, loses Tart or is removed.
 */
function keptHostPool(
  input: Record<string, unknown>,
  stored: PoolSetting | undefined,
  labels: string[],
  text: (field: string, pattern?: RegExp) => string,
  count: (field: string, fallback: number, min: number, max?: number) => number,
): PoolSetting | undefined {
  if (
    stored == null ||
    !onVmHost(stored) ||
    input.account !== stored.account ||
    input.image !== stored.image
  )
    return undefined
  for (const field of ['cpus', 'memoryGb', 'diskGb'] as const)
    if ((input[field] ?? stored[field]) !== stored[field]) return undefined
  const cap = poolCap(
    stored.provider,
    poolMakesMacs(stored) ? 'darwin' : 'linux',
  )
  return {
    ...stored,
    name: text('name', slug),
    type: text('type', slug),
    labels,
    maxNodes: count(
      'maxNodes',
      1,
      1,
      cap == null ? undefined : Math.max(stored.maxNodes, cap),
    ),
    slots: count('slots', 1, 1, 64),
    ttlMinutes: count('ttlMinutes', 60, 1, 24 * 60),
    maxHoursPerNode: count('maxHoursPerNode', 24, 1, 24 * 30),
  }
}

function asPool(
  value: unknown,
  accounts: CloudAccount[],
  hosts?: VmHostLookup,
  stored?: PoolSetting,
  mostMacs?: MostMacs,
): PoolSetting {
  return withTesterSettings(
    poolShape(value, accounts, hosts, stored, mostMacs),
    (value ?? {}) as Record<string, unknown>,
    stored,
  )
}

/** A pool body, checked, but for its tester settings. */
function poolShape(
  value: unknown,
  accounts: CloudAccount[],
  hosts?: VmHostLookup,
  stored?: PoolSetting,
  mostMacs?: MostMacs,
): PoolSetting {
  const given = (value ?? {}) as Record<string, unknown>
  const fingerprint = hostOf(
    typeof given.account === 'string' ? given.account : undefined,
  )
  const browsers = poolBrowsers(given.browsers)
  // A browser pool made a build pool again keeps neither its `browsers`
  // type nor its empty labels: it takes a new pool's.
  const kept =
    browsers == null && stored != null && isBrowserPool(stored)
      ? undefined
      : stored
  // A pool the body leaves without a type keeps the one it has; a new pool
  // on a VM host is the cluster's own hardware, one on a cloud account the
  // cloud's. A browser pool's is `browsers`, unless it was one already.
  const input =
    given.type === undefined
      ? {
          ...given,
          type:
            browsers != null
              ? stored != null && isBrowserPool(stored)
                ? stored.type
                : BROWSERS_TYPE
              : (kept?.type ??
                (fingerprint != null ? ON_PREM_TYPE : CLOUD_TYPE)),
        }
      : given
  const text = (
    field: string,
    pattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/,
  ): string => {
    const out = input[field]
    if (typeof out !== 'string' || !pattern.test(out))
      throw new Error(`pool.${field} is invalid`)
    return out
  }
  const count = (
    field: string,
    fallback: number,
    min: number,
    max?: number,
  ): number => {
    const out = input[field] ?? fallback
    if (
      typeof out !== 'number' ||
      !Number.isSafeInteger(out) ||
      out < min ||
      (max != null && out > max)
    )
      throw new Error(
        `pool.${field} is a whole number ${max == null && !(Number(out) > Number.MAX_SAFE_INTEGER) ? `of at least ${min}` : `from ${min} to ${max ?? Number.MAX_SAFE_INTEGER}`}`,
      )
    return out
  }
  const publicIp = input.publicIp ?? false
  if (typeof publicIp !== 'boolean')
    throw new Error('pool.publicIp is true or false')
  // A pool given no labels keeps its own; a new VM-host pool's machines
  // build and run setup, a new cloud-account pool's build. A browser
  // pool's have none.
  const labels =
    input.labels ??
    (browsers != null
      ? []
      : (kept?.labels ??
        (fingerprint != null ? [BUILDER_LABEL, SETUP_LABEL] : [BUILDER_LABEL])))
  if (
    !Array.isArray(labels) ||
    labels.some((label) => typeof label !== 'string' || !slug.test(label))
  )
    throw new Error('pool.labels is a list of labels')
  if (
    browsers != null &&
    labels.some((label) => label === BUILDER_LABEL || label === SETUP_LABEL)
  )
    throw new Error(
      'a pool with browsers runs no builds; remove the builder and setup labels',
    )
  // Only a save that adds the label is refused: a pool stored with it from
  // before it meant this keeps it, to no effect (`servesTests`).
  const had = stored?.labels.includes(TESTER_LABEL) === true
  if (
    browsers != null &&
    labels.includes(TESTER_LABEL) &&
    !(had && isBrowserPool(stored!))
  )
    throw new Error(
      'a pool with browsers serves no test machines; remove the tester label',
    )
  if (fingerprint != null)
    return withBrowsers(
      withPublicIp(
        hostPool(
          input,
          fingerprint,
          labels as string[],
          text,
          count,
          hosts,
          stored,
        ),
        publicIp,
        stored,
        hosts,
      ),
      browsers,
    )
  if (
    input.provider != null &&
    input.provider !== 'digitalocean' &&
    input.provider !== 'nomac'
  )
    throw new Error('pool.provider is digitalocean or nomac')
  const account = accounts.find((entry) => entry.id === input.account)
  if (account == null)
    throw new Error(
      typeof input.account === 'string'
        ? `pool.account: no cloud account named ${input.account}`
        : 'pool.account names a cloud account',
    )
  // The account's own provider decides, whatever the input says.
  if (account.provider !== 'digitalocean' && account.provider !== 'nomac')
    throw new Error(
      `${typeof input.name === 'string' ? `pool ${input.name}` : 'pool'}: account ${account.id} is an AWS account; pools use DigitalOcean or NoMac accounts`,
    )
  // A droplet or a NoMac Mac has an address of its own.
  if (publicIp)
    throw new Error(
      `${PROVIDER_NAMES[account.provider]} pool machines always have their own address`,
    )
  // Mason keeps a NoMac Mac for up to eight hours, in NoMac's one profile.
  const nomac = account.provider === 'nomac'
  if (
    nomac &&
    labels.includes(TESTER_LABEL) &&
    !(had && stored!.provider === 'nomac')
  )
    throw new Error(
      'a NoMac pool cannot serve test machines; remove the tester label',
    )
  return withBrowsers(
    {
      name: text('name', slug),
      type: text('type', slug),
      account: account.id,
      provider: account.provider,
      region: nomac ? 'nomac' : text('region', /^[a-z0-9-]{2,20}$/),
      size: nomac ? 'standard' : text('size', /^[a-z0-9-]{2,40}$/),
      image: nomac ? 'macos' : text('image'),
      labels: labels as string[],
      maxNodes: count(
        'maxNodes',
        1,
        1,
        poolCap(account.provider, nomac ? 'darwin' : 'linux', {
          most: nomac ? mostMacs?.(account.id) : undefined,
          stored: stored?.account === account.id ? stored.maxNodes : undefined,
        }),
      ),
      slots: count('slots', 1, 1, 64),
      ttlMinutes: count('ttlMinutes', 60, 1, 24 * 60),
      maxHoursPerNode: count(
        'maxHoursPerNode',
        nomac ? 8 : 24,
        1,
        nomac ? 8 : 24 * 30,
      ),
    },
    browsers,
  )
}

/** A pool on a VM host, kept as stored or checked against the host's facts. */
function hostPool(
  input: Record<string, unknown>,
  fingerprint: string,
  labels: string[],
  text: (field: string, pattern?: RegExp) => string,
  count: (field: string, fallback: number, min: number, max?: number) => number,
  hosts: VmHostLookup | undefined,
  stored: PoolSetting | undefined,
): PoolSetting {
  const kept = keptHostPool(input, stored, labels, text, count)
  if (kept != null) return kept
  const host = hosts?.(fingerprint)
  if (host == null) throw new Error(`pool.account: no VM host ${fingerprint}`)
  const facts = host.facts
  if (facts.backend === 'proxmox')
    return proxmoxPool(host.name, facts, fingerprint, labels, text, count)
  if (facts.tartVersion == null)
    throw new Error(
      `${host.name} has no Tart yet: install it from Add a pool on ${host.name}, on the Cloud page, first`,
    )
  const image = text('image', /^[a-z0-9][a-z0-9-]{0,59}$/)
  const offer = facts.images.find((entry) => entry.id === image)
  if (offer == null)
    throw new Error(`pool.image: ${host.name} offers no image ${image}`)
  const macos = offer.os === 'darwin'
  // Tart runs a macOS VM with 2 vCPUs and 4 GB at the least: a Mac with
  // less (an 8 GB Mac keeps 2 GB for VMs) runs none.
  const least = imageMinimums(image)
  if (facts.subscribableGb < least.memoryGb)
    throw new Error(
      `pool.image: ${host.name} has ${facts.subscribableGb} GB for VMs; ${offer.label} needs ${least.memoryGb}`,
    )
  if (facts.cores < least.cpus)
    throw new Error(
      `pool.image: ${host.name} has ${facts.cores} cores for VMs; ${offer.label} needs ${least.cpus}`,
    )
  const minDisk = Math.ceil(offer.minDiskGb / 10) * 10
  // A VM's whole disk must fit what the Mac has free when it is made.
  const maxDisk = Math.floor(facts.freeDiskGb / 10) * 10
  const size = {
    cpus: count(
      'cpus',
      Math.max(least.cpus, Math.min(2, facts.cores)),
      least.cpus,
      facts.cores,
    ),
    memoryGb: count(
      'memoryGb',
      Math.max(least.memoryGb, Math.min(macos ? 4 : 2, facts.subscribableGb)),
      least.memoryGb,
      facts.subscribableGb,
    ),
    diskGb: count('diskGb', minDisk, minDisk, maxDisk),
  }
  if (size.diskGb % 10 !== 0)
    throw new Error(
      `pool.diskGb is a multiple of 10 from ${minDisk} to ${maxDisk}`,
    )
  return {
    name: text('name', slug),
    type: text('type', slug),
    account: `${HOST_ACCOUNT}${fingerprint}`,
    provider: 'tart',
    region: 'local',
    size: localSize(size),
    image,
    labels,
    // A Mac runs at most two macOS VMs at once (Apple's licence).
    maxNodes: count(
      'maxNodes',
      1,
      1,
      poolCap('tart', offer.os === 'darwin' ? 'darwin' : 'linux'),
    ),
    slots: count('slots', 1, 1, 64),
    ttlMinutes: count('ttlMinutes', 60, 1, 24 * 60),
    maxHoursPerNode: count('maxHoursPerNode', 24, 1, 24 * 30),
    ...size,
  }
}

/** How many first boots in a row a pool's snapshot may fail before it is dropped. */
const SNAPSHOT_SETUP_FAILURES = 3

/** A pool, or a machine in it, that is not there. */
export class PoolMachineMissing extends Error {}

/**
 * Whether test machines are made in a pool: it is labelled `tester`, and its
 * machines are neither for browsers nor NoMac's, where the label does nothing.
 */
const servesTests = (
  pool: Pick<PoolSetting, 'labels' | 'browsers' | 'provider'>,
): boolean =>
  pool.labels.includes(TESTER_LABEL) &&
  !isBrowserPool(pool) &&
  pool.provider !== 'nomac'

/** Whether a pool makes test machines and runs no builds; its `setup` label still counts. */
const testsOnly = (
  pool: Pick<PoolSetting, 'labels' | 'browsers' | 'provider'>,
): boolean => servesTests(pool) && !pool.labels.includes(BUILDER_LABEL)

/** A pool machine as a public address's lease names it: by its `cloud_machines` id. */
const poolHolder = (id: number): LeaseHolder => ({
  kind: 'pool',
  id: String(id),
})

/**
 * How long a pool waits after the provider refused or failed a new machine:
 * a minute, or five when it has no machine to spare (a NoMac account at its
 * limit), which a minute later would rarely have changed.
 */
export function refusalBackoff(error: unknown): number {
  return error instanceof ProviderError && error.kind === 'capacity'
    ? 5 * 60_000
    : 60_000
}

/**
 * The `cloud` settings area: the monthly budget and the pools, each naming
 * one of `accounts`. Provider keys live in cloud accounts, not here.
 */
/** The one monthly cloud budget in dollars when none is set. */
export const DEFAULT_MONTHLY_BUDGET = 200

/** The short name a cloud machine's node name carries, by its provider. */
const PROVIDER_PREFIXES: Record<string, string> = {
  aws: 'AWS',
  digitalocean: 'DO',
  nomac: 'NoMac',
  tart: 'Tart',
  proxmox: 'Proxmox',
}

/** A node's name with its cloud provider's, as `NoMac: <session>`; unchanged for any other node. */
export function providerLabel(name: string, provider?: string): string {
  const prefix = provider == null ? undefined : PROVIDER_PREFIXES[provider]
  return prefix == null ? name : `${prefix}: ${name}`
}

/** The most Macs a NoMac account runs at once; undefined until NoMac has said. */
export type MostMacs = (account: string) => number | undefined

export function cloudArea(
  accounts: () => CloudAccount[],
  hosts?: VmHostLookup,
  mostMacs?: MostMacs,
): SettingsArea {
  return {
    validate: (input, previous): SettingValue => {
      const value = (input ?? {}) as Record<string, unknown>
      if (value.token != null)
        throw new Error(
          'Provider keys are cloud accounts now: add the token on the Cloud page and name its account in each pool',
        )
      const budget = value.monthlyBudget ?? DEFAULT_MONTHLY_BUDGET
      if (typeof budget !== 'number' || !Number.isFinite(budget) || budget < 0)
        throw new Error('monthlyBudget is a number of dollars')
      if (value.pools != null && !Array.isArray(value.pools))
        throw new Error('pools is a list')
      const known = accounts()
      const stored = (previous as { pools?: PoolSetting[] } | undefined)?.pools
      const pools = ((value.pools ?? []) as unknown[]).map((pool) => {
        const name = (pool as { name?: unknown } | null)?.name
        try {
          return asPool(
            pool,
            known,
            hosts,
            stored?.find((entry) => entry.name === name),
            mostMacs,
          )
        } catch (error) {
          // Name the pool: a save carries every pool, not just the one changed.
          const message = error instanceof Error ? error.message : String(error)
          if (typeof name !== 'string' || message.includes(`pool ${name}`))
            throw error
          throw new Error(`Pool ${name}: ${message}`)
        }
      })
      const names = new Set<string>()
      for (const pool of pools) {
        if (names.has(pool.name))
          throw new Error(`Pool ${pool.name} is listed twice`)
        names.add(pool.name)
      }
      // A value without deviceFarm keeps the stored one.
      const deviceFarm = asDeviceFarmSetting(
        value.deviceFarm === undefined
          ? (previous as { deviceFarm?: unknown } | undefined)?.deviceFarm
          : value.deviceFarm,
        known,
      )
      return {
        monthlyBudget: budget,
        pools,
        deviceFarm,
      } as unknown as SettingValue
    },
  }
}

interface MachineRow {
  id: number
  pool: string
  /** The cloud account it was made in. */
  account: string | null
  provider_id: string | null
  address: string | null
  port: number | null
  fingerprint: string | null
  state:
    | 'creating'
    | 'pairing'
    | 'ready'
    | 'retiring'
    | 'snapshotting'
    | 'destroyed'
  created_at: number
  ready_at: number | null
  last_used: number | null
  destroyed_at: number | null
  from_snapshot: number | null
  size: string
  /** The pool's base image when it was made; none for a machine from before. */
  image: string | null
  error: string | null
  /** `create-failed` while a retiring row's VM may be one a failed create made. */
  release_via: 'create-failed' | null
  /** 1 when it was made for a browser pool: it takes no stage, and offers its pool's browsers. */
  browsers: 0 | 1
  /** What it was made with (`MadeWith`, JSON); none for a machine from before. */
  made_with: string | null
}

/** What a machine's row says of its pool as it was when it made the machine. */
type MadeRow = Pick<
  MachineRow,
  'account' | 'image' | 'size' | 'browsers' | 'made_with'
>

/** A pool machine, as `GET /api/v2/cloud/pools` lists it. */
export interface PoolMachineAnswer {
  id: number
  state: MachineRow['state']
  /** What it was made for, and does until it retires, whatever its pool is saved as since. */
  madeFor: PoolMachineRole
  /** The link address; `vm:<name>` for a VM host's machine. */
  address: string | null
  /** The provider's name for it. */
  name?: string
  /** Its node, once it has paired. */
  fingerprint?: string
  created: number
  /** The public address it leased, in a `publicIp` pool. */
  publicAddress?: string
  /** A ready browser pool machine's browsers, as the mesh view last listed them. */
  browsers?: { offered: BrowserCounts; leased: BrowserCounts }
}

/**
 * How a browser pool machine's drain before its retire went: its browsers
 * withdrawn and no lease on it, or no link (so no lease to wait for), or
 * the retire is held back: the drain push was not applied, a lease landed
 * while it drained, or its leases could not be read.
 */
export type DrainAnswer =
  | 'withdrawn'
  | 'noLink'
  | 'unapplied'
  | 'leased'
  | 'unread'

/**
 * Why a stage waits for a pool, and whether the pool is serving it or
 * cannot now: the first pool matching its entry that serves it, else the
 * last one asked, with the pools passed over before it and why.
 */
export interface PoolAnswer {
  /** The pool's name. */
  pool: string
  reason: string
  /** Starting, waiting for or full of machines: the stage waits on this pool. */
  serving: boolean
  /** The matching pools before it that cannot serve now, in order. */
  skipped: Array<{ pool: string; reason: string }>
  /** When it starts a machine for the stage: `<provider> on <host>, <image>, <size>`. */
  starting?: string
}

/** What a stage is told while a pool's machine boots for it. */
const bootingText = (pool: string): string =>
  `Waiting for a ${pool} machine to start`

/** Why a request waits at a full pool while a machine gives way to it (`pickGivingWay`). */
const givingWayText = (pool: string): string =>
  `Waiting for a ${pool} machine of its earlier setting to retire`

/**
 * How long after it pairs an idle browser machine of an earlier setting is
 * counted on while the mesh view lists none of its browsers. Its image may
 * have none that works, which a save of another image may be for.
 */
const LISTING_MS = 5 * 60_000

/**
 * How long a Mac whose stop NoMac has not confirmed counts as going. It
 * takes minutes to wipe one; what waits then asks another to make room.
 */
const WIPING_MS = 10 * 60_000

/** What a request asks of a pool, or of a machine as the pool that made it was. */
type PoolOffer = Pick<
  PoolSetting,
  'type' | 'labels' | 'browsers' | 'provider' | 'account' | 'image' | 'size'
>

/** No browser of any set. */
const NO_BROWSERS: BrowserCounts = {
  generic: 0,
  gpu: 0,
  videoDecode: 0,
  hevc: 0,
}

/** A browser set's waiters left over at full pools, in the order they would take them. */
interface CrowdedSet {
  set: BrowserSet
  need: number
  /** Of `need`, those allowed to start a paid machine. */
  paid: number
  pools: Array<{ name: string; paid: boolean; effective: BrowserCounts }>
}

/** Something that happened to a pool's machine, for the stages waiting on the pool. */
export interface PoolEvent {
  pool: string
  /** The machine's ID; none for the pool's own event, such as no free address. */
  machine?: number
  text: string
}

/** How often a paid account's prices are read, and how long after a read that failed. */
const PRICES_MS = 3_600_000
const PRICES_RETRY_MS = 5 * 60_000

/** Ascending, with what is not known last. */
const ascending = (a: number | undefined, b: number | undefined): number => {
  const [x, y] = [a ?? Infinity, b ?? Infinity]
  return x === y ? 0 : x < y ? -1 : 1
}

/** How long a ready machine is without a link before its provider is asked for it. */
const UNLINKED_MS = 2 * 60_000
/** How long between two asks for one machine. */
const STOPPED_ASK_MS = 60_000

export interface PoolsOptions {
  master: MasterDatabase
  registry: NodeRegistry
  /** The `cloud` setting. */
  setting: () => CloudSetting | undefined
  /** A cloud account's key, by its ID. */
  accountKey: (account: string) => string | undefined
  /** A cloud account's provider, by its ID. */
  accountProvider?: (account: string) => CloudProviderName | undefined
  /** The most Macs each NoMac account runs at once: what NoMac last said, its next read, and word that a start hit it. */
  macLimits?: {
    most: MostMacs
    read: () => Promise<void>
    reached: (account: string) => void
  }
  /** The master's NoMac SSH key, and NoMac's API and gateway for tests. */
  nomac?: Omit<NoMacOptions, 'sshKey'> & {
    sshKey?: NoMacOptions['sshKey']
  }
  /** A provider for a key; DigitalOcean by default. */
  provider?: (token: string) => CloudProvider
  /** A worker's VM host, for `host:<fingerprint>` pools. */
  vmHost?: (fingerprint: string) => RemoteVmHost | undefined
  /** Tart or Proxmox: the backend a VM host last reported. */
  vmHostBackend?: (fingerprint: string) => string | undefined
  /** A Proxmox host's architecture, as it last reported it. */
  vmHostArch?: (fingerprint: string) => 'x64' | 'arm64' | undefined
  /** The VM hosts' public addresses, which a `publicIp` pool's machines lease. */
  hostAddresses?: () => HostAddresses | undefined
  /** Whether a worker is running or preparing a stage, or holds a browser lease. */
  busy: (fingerprint: string) => boolean
  /** Ends the stages of a worker whose machine has stopped or gone. */
  workerGone?: (fingerprint: string, reason: string) => void
  /**
   * Drains a browser pool machine's node before its retire: its browsers
   * are withdrawn, and the answer says whether the retire may go on.
   */
  drain?: (fingerprint: string) => Promise<DrainAnswer>
  /** A browser pool machine's offered and leased browsers, from the mesh view. */
  browsers?: (
    fingerprint: string,
  ) => { offered: BrowserCounts; leased: BrowserCounts } | undefined
  /** The master's own release on GitHub, which new machines install. */
  github?: () => { repository: string; version: string } | undefined
  /** A GitHub release's asset names; the GitHub API by default. */
  releaseAssets?: (repository: string, version: string) => Promise<string[]>
  /** The master's public address, for the firewall rule. */
  publicAddress?: () => Promise<string | undefined>
  /**
   * This master's short id, in its machines' tags, firewall and snapshot
   * names: a provider account can hold other masters' pools, and only this
   * master's are ever cleaned up.
   */
  masterId: string
  /** The link port machines listen on. */
  linkPort?: number
  /** The mesh port their engines listen on, open to everyone (mutual TLS guards it). */
  meshPort?: number
  tickMs?: number
  /**
   * Every cloud spend source, the pools' among them: the budget is checked
   * against its total. The pools' own spend when absent.
   */
  spend?: CloudSpend
  /** How long a machine may take to boot and pair. */
  pairTimeoutMs?: number
  /** After each pass, with the month's spend known: Device Farm's budget gate, and the budget's pop-ups. */
  afterPass?: () => void
  /**
   * A browser pool machine's row turned `ready`, naming its node: the
   * push that came with its link may have gone before the row named it a
   * pool's. A build pool machine's pairing calls nothing.
   */
  paired?: (fingerprint: string) => void
  log?: (line: string) => void
}

/**
 * The time each project's stages ran on each pool machine alive between ?1
 * and ?2, inside both the span and the machine's life; a stage with no end
 * is still running. `CROSS JOIN` keeps the order: the machines first, then
 * their own stages by `job_stages_worker`, so it scans neither `job_stages`
 * nor `jobs`. A stage a restarted run reused ran once, for the first run.
 */
export const PROJECT_TIME_SQL = `SELECT m.id machine, m.created_at, m.destroyed_at, p.slug project,
    SUM(MIN(COALESCE(s.finished,?2),COALESCE(m.destroyed_at,?2),?2)-MAX(s.started,m.created_at,?1)) ms
  FROM cloud_machines m CROSS JOIN job_stages s CROSS JOIN jobs j CROSS JOIN projects p
  WHERE m.created_at<?2 AND (m.destroyed_at IS NULL OR m.destroyed_at>?1)
    AND s.worker=m.fingerprint AND s.reused=0
    AND MIN(COALESCE(s.finished,?2),COALESCE(m.destroyed_at,?2),?2)>MAX(s.started,m.created_at,?1)
    AND j.id=s.job_id AND p.id=j.project_id
  GROUP BY m.id, p.id`

/** The GitHub release a machine installs Mason from. */
type Installer = { repository: string; version: string }

/**
 * A Linux browser pool machine's next step: the libraries Chrome loads,
 * which a server image lacks, from its package manager. Ubuntu 24.04 and
 * Debian 13 name the sound library `libasound2t64`, Debian 12 `libasound2`.
 * A machine that has them (a clone of the pool's snapshot) skips the step:
 * on apt it looks for the libraries' shared objects in the linker cache
 * and for the fonts' packages, since Ubuntu 24.04 and Debian 13 ship
 * several of the libraries only as `t64` packages (`libgtk-3-0t64`) that
 * `dpkg -s` does not find under the old names.
 * apt waits up to 5 minutes for the dpkg lock, which apt-daily and
 * unattended-upgrades often hold on a machine's first boot, and its list
 * update is tried up to 10 times, 15 s apart; dnf waits for its own lock.
 */
export const INSTALL_BROWSER_LIBS = `if command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  libs="libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libgbm1 libgtk-3-0 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libpango-1.0-0 libcairo2 fonts-liberation fonts-noto-color-emoji"
  have=1
  cache=$(ldconfig -p 2>/dev/null || true)
  for so in libnss3.so libatk-1.0.so.0 libatk-bridge-2.0.so.0 libcups.so.2 libdrm.so.2 libgbm.so.1 libgtk-3.so.0 libxkbcommon.so.0 libXcomposite.so.1 libXdamage.so.1 libXfixes.so.3 libXrandr.so.2 libpango-1.0.so.0 libcairo.so.2 libasound.so.2; do
    case "$cache" in *"$so ("*) ;; *) have=0 ;; esac
  done
  if [ "$have" != 1 ] || ! dpkg -s fonts-liberation fonts-noto-color-emoji >/dev/null 2>&1; then
    tries=0
    until apt-get -o DPkg::Lock::Timeout=300 update -q; do
      tries=$((tries + 1))
      if [ "$tries" -ge 10 ]; then exit 1; fi
      sleep 15
    done
    asound=libasound2t64
    apt-cache show libasound2t64 >/dev/null 2>&1 || asound=libasound2
    apt-get -o DPkg::Lock::Timeout=300 install -y -q $libs "$asound"
  fi
elif command -v dnf >/dev/null 2>&1; then
  libs="nss atk at-spi2-atk cups-libs libdrm mesa-libgbm gtk3 libxkbcommon libXcomposite libXdamage libXfixes libXrandr pango cairo alsa-lib liberation-fonts google-noto-color-emoji-fonts"
  rpm -q $libs >/dev/null 2>&1 || dnf install -y -q $libs
fi`

/**
 * A Linux browser pool machine's step after Chrome's libraries: Ubuntu
 * 24.04 keeps unprivileged users out of user namespaces through AppArmor,
 * and Chromium's sandbox needs one, so Chromium as the worker's user aborts
 * with "No usable sandbox". An AppArmor profile for the engine's Chromium
 * download grants it `userns`, as Ubuntu's own `chrome` profile does for
 * Google Chrome. A release without the restriction (Debian, Fedora) is left
 * alone.
 */
export const ALLOW_CHROMIUM_USERNS = `if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] && command -v apparmor_parser >/dev/null 2>&1; then
  cat > /etc/apparmor.d/mason-chromium <<'MASON_APPARMOR'
abi <abi/4.0>,
include <tunables/global>

profile mason-chromium /var/lib/mason/.maestro-d/browsers/*/chrome flags=(unconfined) {
  userns,
  include if exists <local/mason-chromium>
}
MASON_APPARMOR
  apparmor_parser -r /etc/apparmor.d/mason-chromium
fi`

/**
 * A Linux machine's first step: git, which a stage's checkout needs and
 * some base images (Debian's, Fedora's) lack, from its package manager.
 */
export const INSTALL_GIT = `if ! command -v git >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -q
    apt-get install -y -q git
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q git
  fi
fi`

/**
 * Installs a release with its install.sh, unless the machine already runs
 * it, as a clone of its pool's snapshot does. install.sh reads the release
 * from GitHub's API, whose limit for requests without a token (60 an hour)
 * every machine behind one address shares: a VM host's VMs, and the rest
 * of its site. It installs as root in /opt/mason: the script runs as root,
 * or as an account that has `sudo` without a password.
 */
export function installRelease(
  installer: Installer,
  account: 'root' | 'sudo',
): string {
  const prefix = '/opt/mason'
  const file =
    account === 'sudo' ? '~/mason-install.sh' : '/root/mason-install.sh'
  const version = installer.version
  return `if [ "$(readlink "${prefix}/current" 2>/dev/null)" = '${version}' ] && [ -x "${prefix}/${version}/bin/mason" ]; then
  echo "Mason ${version} is already installed"
else
  curl -fsSL https://github.com/${installer.repository}/releases/latest/download/install.sh -o ${file}
  ${account === 'sudo' ? 'sudo -n ' : ''}bash ${file} --version ${version}
  rm -f ${file}
fi`
}

/** A release's asset names from the GitHub API (public repositories need no token). */
async function gitHubReleaseAssets(
  repository: string,
  version: string,
): Promise<string[]> {
  const response = await fetch(
    `https://api.github.com/repos/${repository}/releases/tags/v${version}`,
    {
      headers: { Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(15_000),
    },
  )
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
  const body = (await response.json()) as { assets?: Array<{ name: string }> }
  return (body.assets ?? []).map((asset) => asset.name)
}

const TAG = 'mason-pool'
/** Every machine state but `destroyed`, for reads the state index serves. */
const LIVE_STATES = "'creating','pairing','ready','retiring','snapshotting'"

/** NoMac's largest session limits: eight hours, and an hour idle. */
const NOMAC_MAX_SECONDS = 8 * 3600
const NOMAC_MAX_IDLE_SECONDS = 3600

/**
 * The limits a NoMac session is created with: the pool's hours per machine,
 * and NoMac's own idle stop ten minutes after the pool would retire the Mac,
 * both within what NoMac allows. The idle stop only backs up the pool's.
 */
export function nomacLimits(pool: {
  maxHoursPerNode: number
  ttlMinutes: number
}): { maxSeconds: number; idleSeconds: number } {
  return {
    maxSeconds: Math.min(pool.maxHoursPerNode * 3600, NOMAC_MAX_SECONDS),
    idleSeconds: Math.min((pool.ttlMinutes + 10) * 60, NOMAC_MAX_IDLE_SECONDS),
  }
}
/** Cloud machines are x86-64 Linux droplets. */
const machinePlatform = 'linux-x64'

/** Whether a pool's machines are VMs on one of the master's VM hosts. */
export const onVmHost = (pool: Pick<PoolSetting, 'provider'>): boolean =>
  pool.provider === 'tart' || pool.provider === 'proxmox'

/** Whether a pool's machines are Macs: NoMac's, or macOS VMs on a Mac. */
export const poolMakesMacs = (
  pool: Pick<PoolSetting, 'provider' | 'image'>,
): boolean =>
  pool.provider === 'nomac' ||
  (pool.provider === 'tart' && imageById(pool.image)?.os === 'darwin')

/**
 * The release tarball a pool's machines install: a NoMac Mac and a macOS
 * VM are Apple silicon, a Linux VM on a Mac ARM64, a droplet x86-64, and a
 * VM on a Proxmox node the node's own architecture (x86-64 until it says).
 */
export function poolPlatform(
  pool: Pick<PoolSetting, 'provider' | 'image'>,
  hostArch?: 'x64' | 'arm64',
): string {
  if (poolMakesMacs(pool)) return 'darwin-arm64'
  if (pool.provider === 'tart') return 'linux-arm64'
  if (pool.provider === 'proxmox') return `linux-${hostArch ?? 'x64'}`
  return machinePlatform
}

/**
 * The system and architecture of a pool's machines, as a node selector
 * names them: from `poolMakesMacs` and `poolPlatform`, so they agree.
 */
export function poolMachineFacts(
  pool: Pick<PoolSetting, 'provider' | 'image'>,
  hostArch?: 'x64' | 'arm64',
): { os: 'macos' | 'linux'; arch: 'x64' | 'arm64' } {
  return {
    os: poolMakesMacs(pool) ? 'macos' : 'linux',
    arch: poolPlatform(pool, hostArch).split('-')[1] as 'x64' | 'arm64',
  }
}

/**
 * A failure the account's other machines meet too: a link that dropped or
 * timed out, a VM host that is away, a provider's rate limit or outage. A
 * VM host's own answer about one VM (code `host`) is not.
 */
const accountWide = (error: unknown): boolean =>
  (isTransient(error) &&
    !(error instanceof ProviderError && error.code === 'host')) ||
  (error instanceof LinkError &&
    (error.code === 'closed' || error.code === 'timeout'))

/** A read's answer that the provider failed the machine (a NoMac session): it is as gone. */
const failedMachine = (error: unknown): boolean =>
  error instanceof MachineFailed

/** The `lanes` key of a VM host account's pairing lane. */
const pairLane = (account: string): string => `pair:${account}`

/** The `lanes` key of a cloud account's browser pool machines' drains and retires. */
const drainLane = (account: string): string => `drain:${account}`

/** The `lanes` key of a NoMac Mac's pairing, retire or stop. */
const macLane = (machine: number): string => `mac:${machine}`

/** NoMac keeps this many of an account's starts waiting for a Mac and refuses more. */
const NOMAC_WAITING_STARTS = 5

/** How a NoMac account stands against its limit: none until NoMac has said one. */
interface MacCount {
  live: number
  /** Of `live`, those being made or pairing. */
  starting: number
  /** The pools they are in. */
  pools: Set<string>
}

/** A machine or snapshot still to destroy (`strays`). */
interface Stray {
  account: string
  row?: number
  after?: number
  via?: LeaseReleaseVia
  /** How many times in a row its VM host refused the destroy. */
  refusals?: number
  /** A snapshot the master has no record of, to delete; else a VM. */
  snapshot?: true
}

const noMacs = (): MacCount => ({ live: 0, starting: 0, pools: new Set() })

/** Why an account at its limit starts no Mac. */
const macsFull = (most: number): string =>
  `NoMac runs at most ${most} ${most === 1 ? 'Mac' : 'Macs'} at once for its account`
/** Why an account with as many waiting starts as NoMac keeps starts no Mac. */
const MACS_WAITING = `${NOMAC_WAITING_STARTS} Macs of its account are starting`

/** The `lanes` key of a cloud machine that makes room. */
const roomLane = (id: number): string => `room:${id}`

/**
 * Cloud node pools: a node type backed by machines the master creates when
 * a stage needs one and none is free, reuses across stages up to `slots` at
 * a time, and retires after `ttlMinutes` idle by scrubbing, snapshotting and
 * destroying them; the next machine starts from that snapshot.
 */
export class Pools {
  private timer: NodeJS.Timeout | undefined
  private ticking: Promise<void> | undefined
  private stopped = false
  /**
   * Pairing material of machines still booting, by machine ID, and when the
   * provider's create returned (after any image pull); never stored.
   */
  private readonly pending = new Map<
    number,
    { certificateHash: string; secret: string; since?: number }
  >()
  /**
   * Machines still to destroy, by provider ID with their account: VMs whose
   * create failed after the host may have made them (the link dropped
   * mid-create), and retired machines whose destroy failed, with their row,
   * which counts until the destroy is done. Asked again on the next passes,
   * while the provider is offline or rate-limited too.
   */
  private readonly strays = new Map<string, Stray>()
  /** The NoMac accounts whose last stray's destroy got no answer: asked for one a pass. */
  private readonly unanswered = new Set<string>()
  /**
   * Each VM host's work a pass started, until it is done: its reconcile,
   * sweeps and retires. A host's requests can take many minutes (a full
   * copy for a snapshot, a refused destroy that runs to its timeout), so
   * they run beside the pass, one lane a host, and no host holds up
   * another's or a cloud machine's pairing. A cloud account's browser pool
   * machines retire in a lane of their own too (`startDrains`): each drain
   * waits seconds on its engine.
   */
  private readonly lanes = new Map<string, Promise<void>>()
  /** A VM host whose reconcile failed by its own answer: asked again after. */
  private readonly reconcileWaits = new Map<
    string,
    { after: number; failures: number }
  >()
  /** Consecutive failed first boots of machines made from a snapshot, by snapshot. */
  private readonly snapshotFailures = new Map<number, number>()
  /** Gone pools' snapshots whose delete failed, by snapshot, until a time. */
  private readonly goneSnapshots = new Map<number, number>()
  /** Pools waiting after a provider failure, until a time, with the reason. */
  private readonly backoff = new Map<
    string,
    { until: number; reason: string }
  >()
  private readonly retiring = new Set<number>()
  /**
   * The stages and setups that found pools at their maximum when they last
   * asked, each with the full pools of each of its entries, in the order it
   * would take them.
   */
  private readonly crowded = new Map<string, Map<string, string[]>>()
  /** The browser sets left waiting at full pools when they last asked, the most capable first. */
  private crowdedSets: CrowdedSet[] = []
  /** The machines whose browsers waiting leases counted on when they last asked. */
  private readonly countedOn = new Set<number>()
  /**
   * The machines picked to make room (`pickGivingWay`), with their pool,
   * until they are destroyed or not wanted gone any more.
   */
  private readonly givingWay = new Map<number, string>()
  /**
   * The Macs NoMac is still wiping though their retire is over (it failed,
   * or the last master began it), since when a pass has seen so.
   */
  private readonly wiping = new Map<
    number,
    { pool: string; since: number; earlier: boolean }
  >()
  /** How often each live machine's retire was put off (`drained`), for `pickGivingWay`. */
  private readonly passedOver = new Map<number, number>()
  /**
   * The machines of an earlier setting being retired now, whatever for,
   * with their pool. Each holds its place in the pool's maximum until it
   * is destroyed, so old and new machines stay within it together, and is
   * not snapshotted.
   */
  private readonly holding = new Map<number, string>()
  /**
   * Ready machines with no link, by ID: since when, when their provider was
   * last asked for them, and whether it then said they were off or gone.
   */
  private readonly unlinked = new Map<
    number,
    { since: number; asked?: number; stopped?: boolean }
  >()
  /** The places taken in each pool, by its own machines and by test machines. */
  readonly room: PoolRoom
  /** Each paid account's sizes as last read, and when they are read next. */
  private readonly prices = new Map<
    string,
    { next: number; sizes?: Map<string, SizeFacts>; failed?: string }
  >()
  /**
   * The stage (`<job>/<stage>`) each machine was started for, by machine,
   * while it is made. Kept in memory: after a restart a machine still
   * starting was started for no stage.
   */
  private readonly startedFor = new Map<number, string>()
  /** Each Proxmox host's architecture, as last read, and when. */
  private readonly hostArchs = new Map<
    string,
    { arch: 'x64' | 'arm64'; at: number }
  >()
  /**
   * VM-host accounts whose host did not answer when the master started: each
   * pass reconciles them once their link is up, and their pools make no
   * machine until then.
   */
  private readonly unreconciled = new Set<string>()
  /** The address each account's firewall admits, by account. */
  private readonly firewallFor = new Map<string, string>()
  private providers = new Map<string, CloudProvider>()
  /**
   * The pool and machine ID of each VM host machine being made, by its VM
   * name, and its first-boot events held back until its pool has said it
   * was created.
   */
  private readonly named = new Map<
    string,
    { pool: string; machine: number; held?: string[] }
  >()
  /** Hears each pool machine's events: created, first boot, paired, destroyed, backoff. */
  readonly events = new Set<(event: PoolEvent) => void>()

  constructor(private readonly options: PoolsOptions) {
    this.room = new PoolRoom({
      db: (): MasterDatabase['db'] => this.db,
      pools: (): PoolSetting[] => this.pools(),
      leaving: (): number[] =>
        [...this.retiring].filter((id) => !this.holding.has(id)),
      holding: (): Iterable<number> => this.holding.keys(),
    })
  }

  /**
   * Tells each listener, best effort: a listener that throws (a stage log
   * that cannot be written) changes no machine's lifecycle.
   */
  private emit(pool: string, machine: number | undefined, text: string): void {
    for (const listener of this.events)
      try {
        listener({ pool, text, ...(machine == null ? {} : { machine }) })
      } catch {
        // The event is dropped for that listener.
      }
  }

  /**
   * A VM's first boot started, finished or failed, from its host's
   * provider; held back until the machine's `created` event.
   */
  private setupEvent(name: string, text: string): void {
    const made = this.named.get(name)
    if (made == null) return
    if (made.held != null) made.held.push(text)
    else this.emit(made.pool, made.machine, text)
  }

  /** Stops relaying a machine's first-boot events: it paired or is gone. */
  private forget(machine: number): void {
    this.unlinked.delete(machine)
    for (const [name, made] of this.named)
      if (made.machine === machine) this.named.delete(name)
  }

  /** A pool waits until a time, saying why; its waiting stages hear it. */
  private backOff(
    pool: string,
    machine: number | undefined,
    ms: number,
    reason: string,
  ): void {
    this.backoff.set(pool, { until: this.now() + ms, reason })
    this.emit(
      pool,
      machine,
      `backing off ${Math.round(ms / 60_000)} min: ${reason}`,
    )
  }

  private get db(): MasterDatabase['db'] {
    return this.options.master.db
  }
  private now(): number {
    return this.options.master.now()
  }
  private log(line: string): void {
    this.options.log?.(line)
  }

  /** The tag on this master's pool machines, and its snapshots' name prefix. */
  private tag(): string {
    return poolTag(this.options.masterId)
  }

  /**
   * The provider of a cloud account, while the account has a key: NoMac for
   * a NoMac account, DigitalOcean for a DigitalOcean one (or when the
   * account's provider is not known, as in tests), and none for any other,
   * so no other account's key ever reaches DigitalOcean. One instance per
   * key, which test machines share; DigitalOcean's measures its page cache
   * with the master's clock.
   */
  providerOf(account: string | null | undefined): CloudProvider | undefined {
    if (account == null) return undefined
    const fingerprint = hostOf(account)
    if (fingerprint != null) {
      const host = this.options.vmHost?.(fingerprint)
      if (host == null) return undefined
      let provider = this.providers.get(account)
      if (provider == null) {
        provider = new VmHostProvider(host, {
          linkPort: this.options.linkPort ?? 9310,
          now: (): number => this.now(),
          onSetup: (name: string, text: string): void => {
            this.setupEvent(name, text)
          },
        })
        this.providers.set(account, provider)
      }
      return provider
    }
    const kind = this.options.accountProvider?.(account)
    if (kind != null && kind !== 'digitalocean' && kind !== 'nomac')
      return undefined
    const token = this.options.accountKey(account)
    if (token == null) return undefined
    let provider = this.providers.get(token)
    if (provider == null) {
      const nomac = this.options.nomac
      provider =
        kind === 'nomac' && nomac?.sshKey != null
          ? new NoMac(token, {
              ...nomac,
              sshKey: nomac.sshKey,
              ending: (): boolean => this.stopped,
            })
          : (
              this.options.provider ??
              ((value: string): CloudProvider =>
                new DigitalOcean(value, undefined, undefined, () => this.now()))
            )(token)
      this.providers.set(token, provider)
    }
    return provider
  }

  /** The account a machine belongs to: its own, or its pool's for rows made before accounts. */
  private accountOf(row: MachineRow): string | undefined {
    return row.account ?? this.pool(row.pool)?.account
  }
  /** Accounts that pools or remaining machines use. */
  private accounts(): string[] {
    return [
      ...new Set([
        ...this.pools().map((pool) => pool.account),
        ...this.machines().flatMap((row) => {
          const account = this.accountOf(row)
          return account == null ? [] : [account]
        }),
      ]),
    ]
  }

  pools(): PoolSetting[] {
    return this.options.setting()?.pools ?? []
  }
  pool(name: string): PoolSetting | undefined {
    return this.pools().find((pool) => pool.name === name)
  }

  /** The tester pools' retirement settings, by pool name, in one read of the setting. */
  testerRetirement(): Map<string, TesterSettings> {
    return new Map(
      this.pools().flatMap((pool) => {
        const settings = testerSettings(pool)
        return settings == null ? [] : [[pool.name, settings]]
      }),
    )
  }

  /** The pools labelled `tester`, as test machines are made in them. */
  testerPools(): TesterPool[] {
    return this.pools().flatMap((pool) => {
      if (!servesTests(pool)) return []
      return [
        {
          name: pool.name,
          account: pool.account,
          region: pool.region,
          size: pool.size,
          ...(pool.cpus == null ? {} : { cpus: pool.cpus }),
          ...(pool.memoryGb == null ? {} : { memoryGb: pool.memoryGb }),
          ...(pool.diskGb == null ? {} : { diskGb: pool.diskGb }),
          macos: poolMakesMacs(pool),
        },
      ]
    })
  }

  /**
   * Reads the prices of the paid accounts that pools use, one call each:
   * when a pool first names the account, then each hour. A read that fails
   * keeps the last prices and is tried again in five minutes.
   */
  private async readPrices(): Promise<void> {
    const paid = new Set(
      this.pools()
        .filter((pool) => !onVmHost(pool))
        .map((pool) => pool.account),
    )
    for (const account of this.prices.keys())
      if (!paid.has(account)) this.prices.delete(account)
    await Promise.all(
      [...paid].map(async (account) => {
        const known = this.prices.get(account)
        const now = this.now()
        if (known != null && now < known.next) return
        const provider = this.providerOf(account)
        if (provider?.sizeFacts == null) return
        try {
          const sizes = await provider.sizeFacts()
          this.prices.set(account, { next: now + PRICES_MS, sizes })
        } catch (error) {
          const failed = `Cannot read the prices of account ${account}: ${(error as Error).message}`
          if (failed !== known?.failed) this.log(failed)
          this.prices.set(account, {
            ...known,
            next: now + PRICES_RETRY_MS,
            failed,
          })
        }
      }),
    )
  }

  /** What a pool's machines cost an hour and are: nothing on a VM host; undefined until its account's prices are read. */
  private factsOf(pool: PoolSetting): Partial<SizeFacts> {
    if (!onVmHost(pool))
      return this.prices.get(pool.account)?.sizes?.get(pool.size) ?? {}
    return {
      priceHourly: 0,
      ...(pool.cpus == null ? {} : { cores: pool.cpus }),
      ...(pool.memoryGb == null ? {} : { memoryGb: pool.memoryGb }),
      ...(pool.diskGb == null ? {} : { diskGb: pool.diskGb }),
    }
  }

  /** A pool's price per hour: 0 on a VM host, the provider's own for a paid pool, undefined until it is read. */
  priceOf(pool: PoolSetting): number | undefined {
    return this.factsOf(pool).priceHourly
  }

  /**
   * The pools whose machines match a node selector, the lowest price first,
   * then the fewest cores, the least memory and the least disk, then in
   * settings order; one whose price is not known yet comes last. They are of
   * the same type, the system and architecture it names, and every label it
   * names. A string names a type; `master`, or no type, matches no pool.
   * A pool labelled `tester` and not `builder` matches none.
   */
  poolsFor(entry: NodeSelector): PoolSetting[] {
    return this.cheapestFirst(this.pools().filter(this.matching(entry)))
  }

  /** What `poolsFor` asks of a pool, or of a machine as the pool that made it was. */
  private matching(entry: NodeSelector): (pool: PoolOffer) => boolean {
    const on = typeof entry === 'string' ? { type: entry } : entry
    return (pool) => {
      if (on.type == null || on.type === 'master') return false
      // A browser pool's machines run no builds.
      if (isBrowserPool(pool) || pool.type !== on.type) return false
      if (testsOnly(pool)) return false
      if (!(on.labels ?? []).every((label) => pool.labels.includes(label)))
        return false
      // The system comes from the pool alone; only an architecture asked
      // for reads its host's facts.
      if (on.os != null && on.os !== poolMachineFacts(pool).os) return false
      return (
        on.arch == null ||
        on.arch === poolMachineFacts(pool, this.hostArch(pool)).arch
      )
    }
  }

  /** Pools by `poolsFor`'s order: the lowest price first. */
  private cheapestFirst(pools: PoolSetting[]): PoolSetting[] {
    if (pools.length < 2) return pools
    return pools
      .map((pool) => ({ pool, facts: this.factsOf(pool) }))
      .sort(
        ({ facts: a }, { facts: b }) =>
          ascending(a.priceHourly, b.priceHourly) ||
          ascending(a.cores, b.cores) ||
          ascending(a.memoryGb, b.memoryGb) ||
          ascending(a.diskGb, b.diskGb),
      )
      .map(({ pool }) => pool)
  }

  /**
   * The architecture of a Proxmox pool's host, which its machines share;
   * no other pool's machines take their host's. Read at most once a
   * minute per host, since each scheduling pass asks for every waiting
   * stage's entries and a host's facts come from its stored inventory.
   * An architecture not yet reported is read again on the next call.
   */
  private hostArch(
    pool: Pick<PoolSetting, 'provider' | 'account'>,
  ): 'x64' | 'arm64' | undefined {
    if (pool.provider !== 'proxmox') return undefined
    const host = hostOf(pool.account)
    if (host == null) return undefined
    const known = this.hostArchs.get(host)
    if (known != null && this.now() - known.at < 60_000) return known.arch
    const arch = this.options.vmHostArch?.(host)
    if (arch == null) this.hostArchs.delete(host)
    else this.hostArchs.set(host, { arch, at: this.now() })
    return arch
  }

  /**
   * Whether the pools matching a selector make Macs (NoMac's, or macOS VMs):
   * true when any does; undefined when no pool matches.
   */
  makesMacs(entry: NodeSelector): boolean | undefined {
    const pools = this.poolsFor(entry)
    return pools.length === 0 ? undefined : pools.some(poolMakesMacs)
  }

  /**
   * The machines not destroyed, of one pool or all. Destroyed rows are kept,
   * so the states are named: the state index reads only live machines.
   */
  machines(pool?: string): MachineRow[] {
    return (pool == null
      ? this.db
          .prepare(
            `SELECT * FROM cloud_machines WHERE state IN (${LIVE_STATES}) ORDER BY id`,
          )
          .all()
      : this.db
          .prepare(
            `SELECT * FROM cloud_machines WHERE pool=? AND state IN (${LIVE_STATES}) ORDER BY id`,
          )
          .all(pool)) as unknown as MachineRow[]
  }

  /**
   * What a machine was made with: its row's record, else, for one from
   * before the record, what its pool makes now.
   */
  private madeWith(
    row: Pick<MachineRow, 'made_with'>,
    pool: PoolSetting,
  ): MadeWith {
    return readMade(row.made_with) ?? madeBy(pool)
  }

  /** A machine's pool as it was when it made the machine, for what a request asks of it. */
  private poolThen(row: MadeRow, pool: PoolSetting): PoolOffer {
    const { type, labels, provider, browsers } = this.madeWith(row, pool)
    return {
      type,
      labels,
      provider,
      account: row.account ?? pool.account,
      image: row.image ?? pool.image,
      size: row.size ?? pool.size,
      ...(row.browsers === 1 ? { browsers } : {}),
    }
  }

  /**
   * Whether a machine is of an earlier setting: its role, type, labels,
   * image, size or architecture is not what its pool makes now, so a
   * request may wait for the pool that this machine cannot serve.
   */
  private earlier(row: MachineRow, pool: PoolSetting): boolean {
    const then = this.poolThen(row, pool)
    return (
      (row.browsers === 1) !== isBrowserPool(pool) ||
      then.type !== pool.type ||
      [...then.labels].sort().join() !== [...pool.labels].sort().join() ||
      then.image !== pool.image ||
      then.size !== pool.size ||
      (then.account !== pool.account &&
        poolMachineFacts(then, this.hostArch(then)).arch !==
          poolMachineFacts(pool, this.hostArch(pool)).arch)
    )
  }

  /** Notes whether a machine being retired is of an earlier setting (`holding`). */
  private hold(row: MachineRow): void {
    const pool = this.pool(row.pool)
    if (pool != null && this.earlier(row, pool))
      this.holding.set(row.id, row.pool)
    else this.holding.delete(row.id)
  }

  /** A machine is no longer being retired: it is gone, or stays. */
  private release(id: number): void {
    this.retiring.delete(id)
    this.holding.delete(id)
  }

  /** The pool of each machine picked to make room or already going from an earlier setting. */
  private goingPools(): string[] {
    const wiped = [...this.wiping].filter(([, { earlier }]) => earlier)
    return [
      ...new Map([
        ...this.givingWay,
        ...this.holding,
        ...wiped.map(([id, { pool }]) => [id, pool] as const),
      ]).values(),
    ]
  }

  /** Notes, among the live machines, the Macs being wiped (`wiping`), but for those NoMac refused to stop. */
  private noteWiping(
    machines: MachineRow[],
    pools: Map<string, PoolSetting>,
  ): void {
    const seen = new Map(this.wiping)
    this.wiping.clear()
    for (const row of machines) {
      if (row.state !== 'retiring' || this.retiring.has(row.id)) continue
      const pool = pools.get(row.pool)
      const made =
        pool == null ? readMade(row.made_with) : this.madeWith(row, pool)
      const stray =
        row.provider_id == null ? undefined : this.strays.get(row.provider_id)
      if (made?.provider !== 'nomac' || stray?.after != null) continue
      const since = seen.get(row.id)?.since ?? this.now()
      this.wiping.set(row.id, {
        pool: row.pool,
        since,
        earlier:
          pool != null &&
          this.now() - since < WIPING_MS &&
          this.earlier(row, pool),
      })
    }
  }

  /**
   * The first of these full pools where a machine is going to make room.
   * It reads nothing: a stage asks each second while it waits.
   */
  private makingRoom(full: PoolSetting[]): PoolSetting | undefined {
    const going = new Set(this.goingPools())
    return full.find((pool) => going.has(pool.name))
  }

  /**
   * Picks, at the start of a pass, the machines that make room for what
   * waited at a full pool when it last asked: idle ready ones of an earlier
   * setting, the longest idle first, those whose retire was put off
   * (`drained`) after the others. A place free
   * or being freed by now counts first. Each stage takes the first of its
   * pools that has one, and the stages take one machine of a pool at a
   * time, as a pool starts its machines for them one at a time. Waiting
   * browser leases take as many as they still need, each set from the
   * browsers that the machines made for a more capable one leave spare; a
   * machine just paired, whose browsers they count on, stays.
   * Whether a machine is in use is asked only of those of an earlier
   * setting in the pools waited for.
   */
  private pickGivingWay(): void {
    const stages = [...this.crowded.values()]
    const sets = this.crowdedSets
    const countedOn = new Set(this.countedOn)
    this.crowded.clear()
    this.crowdedSets = []
    this.countedOn.clear()
    for (const id of this.givingWay.keys())
      if (!this.retiring.has(id)) this.givingWay.delete(id)
    if (stages.length === 0 && sets.length === 0) return
    const machines = this.machines()
    const live = new Set(machines.map((row) => row.id))
    for (const id of this.passedOver.keys())
      if (!live.has(id)) this.passedOver.delete(id)
    const count = this.room.count()
    const pools = new Map(this.pools().map((pool) => [pool.name, pool]))
    const since = (row: MachineRow): number =>
      row.last_used ?? row.ready_at ?? row.created_at
    const passed = (row: MachineRow): number => this.passedOver.get(row.id) ?? 0
    this.noteWiping(machines, pools)
    /** The machines going, each with its pool. */
    const going = new Map([...this.givingWay, ...this.holding])
    for (const [id, { pool, since }] of this.wiping)
      if (this.now() - since < WIPING_MS) going.set(id, pool)
    interface Place {
      /** Places free now or once the machines going are destroyed; below 0, how far the pool is over its maximum. */
      room: number
      /** The same of its NoMac account's own limit (`macsLeft`). */
      left: number
      /** The most machines that can start there, should all of `idle` go. */
      most: number
      idle: MachineRow[]
      /** Of `idle`, those on the pool's account: only they make room there. */
      own: MachineRow[]
      taken: number
      spare: BrowserCounts
    }
    const places = new Map<string, Place>()
    const placeOf = (name: string): Place => {
      const known = places.get(name)
      if (known != null) return known
      const pool = pools.get(name)
      const { machines: made, tests } = count(name)
      const leaving = [...going.values()].filter((of) => of === name).length
      const room = (pool?.maxNodes ?? 0) - (made - leaving) - tests
      const left =
        pool == null ? Infinity : this.macsLeft(pool, machines, going)
      const idle =
        pool == null
          ? []
          : machines
              .filter(
                (row) =>
                  row.pool === name &&
                  row.state === 'ready' &&
                  row.fingerprint != null &&
                  row.provider_id != null &&
                  !this.retiring.has(row.id) &&
                  !countedOn.has(row.id) &&
                  this.providerOf(this.accountOf(row)) != null &&
                  this.earlier(row, pool) &&
                  !this.options.busy(row.fingerprint),
              )
              .sort(
                (a, b) =>
                  passed(a) - passed(b) || since(a) - since(b) || a.id - b.id,
              )
      const place: Place = {
        room,
        left,
        most: 0,
        idle,
        own: idle.filter((row) => this.accountOf(row) === pool?.account),
        taken: 0,
        spare: { ...NO_BROWSERS },
      }
      place.most = Math.min(room + idle.length, left + place.own.length)
      places.set(name, place)
      return place
    }
    for (const entries of stages) {
      const place = [...entries.values()]
        .flat()
        .map(placeOf)
        .find(({ most }) => most > 0)
      if (place != null) place.taken = 1
    }
    for (const { set, pools, ...left } of sets) {
      let { need, paid } = left
      for (const { name, paid: costs, effective } of pools) {
        const place = placeOf(name)
        need -= takeBrowsers(place.spare, set, need)
        paid = Math.min(paid, need)
        const more = Math.min(
          Math.ceil((costs ? paid : need) / servingCount(effective, set)),
          place.most - place.taken,
        )
        if (more <= 0) continue
        place.taken += more
        for (const other of BROWSER_SETS)
          place.spare[other] += effective[other] * more
        // As `browserDemand` counts them once the machines start.
        const taken = takeBrowsers(place.spare, set, need)
        need -= taken
        paid = Math.min(Math.max(0, paid - taken), need)
      }
    }
    for (const [name, { room, left, idle, own, taken }] of places) {
      // As many on its account as that needs, then any.
      const there = own.slice(0, Math.max(0, taken - left))
      const others = idle.filter((row) => !there.includes(row))
      const more = Math.max(0, taken - room - there.length)
      for (const row of [...there, ...others.slice(0, more)])
        this.givingWay.set(row.id, name)
    }
  }

  /**
   * Keeps the live machines' records (`made_with`) current, at the start
   * and after each `cloud` save: a browser machine follows its pool's
   * counts while the pool offers browsers, and keeps the last ones once it
   * does not; a machine from before the record gets its pool's setting, but
   * the type, labels and slots its node paired with, as the pool may have
   * been saved since. A machine whose pool is gone, or now makes the other role, is left as it is.
   * One being retired now holds its place if the save made it earlier.
   */
  keepMade(): void {
    const pools = new Map(this.pools().map((pool) => [pool.name, pool]))
    const changed: Array<[string, number]> = []
    for (const row of this.machines()) {
      // One whose retire began before the save.
      if (this.retiring.has(row.id)) this.hold(row)
      const pool = pools.get(row.pool)
      if (pool == null || isBrowserPool(pool) !== (row.browsers === 1)) continue
      const made = readMade(row.made_with)
      const kept: MadeWith =
        made == null
          ? { ...madeBy(pool), ...this.pairedWith(row) }
          : pool.browsers == null
            ? made
            : { ...made, browsers: pool.browsers }
      const text = JSON.stringify(kept)
      if (text !== row.made_with) changed.push([text, row.id])
    }
    if (changed.length === 0) return
    // One transaction: each commit waits for the disk.
    this.options.master.transaction(() => {
      const write = this.db.prepare(
        'UPDATE cloud_machines SET made_with=? WHERE id=?',
      )
      for (const [text, id] of changed) write.run(text, id)
    })
  }

  /** The type, labels and slots a paired machine's node has. */
  private pairedWith(
    row: MachineRow,
  ): Partial<Pick<MadeWith, 'type' | 'labels' | 'slots'>> {
    const node =
      row.state !== 'ready' || row.fingerprint == null
        ? undefined
        : this.options.registry.get(row.fingerprint)
    if (node == null) return {}
    const { type, labels, slots } = node
    // A browser machine pairs with no slots, whatever its pool's are.
    return row.browsers === 1 ? { type, labels } : { type, labels, slots }
  }

  /**
   * The browsers a live browser machine's node offers, by its fingerprint:
   * its pool's counts while the pool offers browsers, those it had when the
   * pool stopped, and none once the pool is removed.
   */
  countsFor(fingerprint: string): BrowserCounts | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM cloud_machines WHERE fingerprint=? AND state<>'destroyed' AND browsers=1",
      )
      .get(fingerprint) as MachineRow | undefined
    const pool = row == null ? undefined : this.pool(row.pool)
    return row == null || pool == null
      ? undefined
      : (pool.browsers ?? readMade(row.made_with)?.browsers)
  }

  /**
   * What still needs a cloud account beside the pools set to use it: the
   * live machines made on it by a pool that is gone or has moved, as
   * without the account they could not be destroyed. One whose destroy the
   * provider refused for good (a revoked key) does not hold the account:
   * removing it writes the machine off (`sweepStrays`).
   */
  usedBy(account: string): string[] {
    return this.machines()
      .filter(
        (row) =>
          this.accountOf(row) === account &&
          this.pool(row.pool)?.account !== account &&
          (row.provider_id == null ||
            this.strays.get(row.provider_id)?.after == null),
      )
      .map((row) => `${row.pool} machine ${row.id} (it retires once idle)`)
  }

  /**
   * The pool of the live browser pool machine whose node this is, whether
   * or not the pool is still there; undefined for any other node.
   */
  ownerOf(fingerprint: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT pool FROM cloud_machines WHERE fingerprint=? AND state<>'destroyed' AND browsers=1",
      )
      .get(fingerprint) as { pool: string } | undefined
    return row?.pool
  }

  /** The nodes of the ready browser pool machines, in one read of the state index. */
  browserNodes(): string[] {
    return (
      this.db
        .prepare(
          "SELECT fingerprint FROM cloud_machines WHERE state='ready' AND browsers=1 AND fingerprint IS NOT NULL ORDER BY id",
        )
        .all() as Array<{ fingerprint: string }>
    ).map((row) => row.fingerprint)
  }

  /**
   * Whether a ready browser machine still offers browsers though its pool
   * offers none now. One whose pool is removed offers none.
   */
  keepsBrowsers(): boolean {
    return this.machines().some(
      (row) =>
        row.browsers === 1 &&
        row.state === 'ready' &&
        this.pool(row.pool) != null,
    )
  }

  /** The node and pool of every live browser pool machine that has a node yet, in one read of the state index. */
  liveBrowserNodes(): Array<{ fingerprint: string; pool: string }> {
    return (
      this.db
        .prepare(
          `SELECT fingerprint,pool FROM cloud_machines WHERE state IN (${LIVE_STATES}) AND browsers=1 AND fingerprint IS NOT NULL ORDER BY id`,
        )
        .all() as Array<{ fingerprint: string; pool: string }>
    ).map((row) => ({ fingerprint: row.fingerprint, pool: row.pool }))
  }

  /**
   * When the live browser pool machine whose node this is reaches the end
   * of its life, by the master's clock; undefined for any other node, or
   * a machine whose pool is gone.
   */
  endOf(fingerprint: string): number | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM cloud_machines WHERE fingerprint=? AND state<>'destroyed' AND browsers=1",
      )
      .get(fingerprint) as MachineRow | undefined
    return row == null ? undefined : this.lifeOf(row)?.end
  }

  /**
   * A browser pool machine's end of life and its length in hours:
   * `ready_at` (`created_at` before it is ready) plus the
   * `maxHoursPerNode` it was made with, so no save ends its leases. A NoMac
   * session is given its `maxSeconds` when it is made, and its boot, install
   * and pairing come out of it, so its end is `created_at` plus those.
   * Undefined for a build machine, or one whose pool is gone. `pool` is its
   * pool's setting, when the caller has read it.
   */
  private lifeOf(
    row: MachineRow,
    pool = this.pool(row.pool),
  ): { end: number; hours: number } | undefined {
    if (row.browsers !== 1) return undefined
    if (pool == null) return undefined
    const { provider, hours } = this.madeWith(row, pool)
    if (provider === 'nomac') {
      const { maxSeconds } = nomacLimits({
        maxHoursPerNode: hours,
        ttlMinutes: pool.ttlMinutes,
      })
      return {
        end: row.created_at + maxSeconds * 1000,
        hours: maxSeconds / 3600,
      }
    }
    return {
      end: (row.ready_at ?? row.created_at) + hours * 3_600_000,
      hours,
    }
  }

  /**
   * The hours of a browser pool machine that has reached the end of its
   * life, which retires even while busy: its leases were capped to end
   * by then. Undefined for any other machine.
   */
  private atLimit(row: MachineRow): number | undefined {
    const life = this.lifeOf(row)
    return life != null && this.now() >= life.end ? life.hours : undefined
  }

  /**
   * A finished probe (`ok`, `noBrowser`) from a browser pool machine's
   * engine: the sets it supports become its pool's record, when the
   * machine runs the pool's current image and size. The latest probe
   * replaces the record; a `checking` one, a `failed` one (no launch
   * answered: a crash, a slow first launch), or another node's, writes
   * nothing.
   */
  recordProbe(fingerprint: string, probe: BrowserProbe): void {
    if (probe.state === 'checking' || probe.state === 'failed') return
    const row = this.db
      .prepare(
        "SELECT pool,image,size FROM cloud_machines WHERE fingerprint=? AND state<>'destroyed' AND browsers=1 ORDER BY id DESC LIMIT 1",
      )
      .get(fingerprint) as
      | { pool: string; image: string | null; size: string }
      | undefined
    if (row == null) return
    const pool = this.pool(row.pool)
    if (
      pool == null ||
      !isBrowserPool(pool) ||
      row.image !== pool.image ||
      row.size !== pool.size
    )
      return
    const supported = supportedSets(probe)
    const ended = Date.parse(probe.checkedAt ?? '')
    const at = Number.isFinite(ended) ? ended : this.now()
    const before = this.browserSupport(pool)
    // An older probe (a node reporting again after a restart) leaves a
    // newer record of the same image and size alone.
    this.db
      .prepare(
        `INSERT INTO pool_browser_probes(pool,image,size,supported,browser,at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(pool) DO UPDATE SET image=excluded.image, size=excluded.size,
          supported=excluded.supported, browser=excluded.browser, at=excluded.at
        WHERE excluded.at>=pool_browser_probes.at OR pool_browser_probes.image<>excluded.image
          OR pool_browser_probes.size<>excluded.size`,
      )
      .run(
        pool.name,
        pool.image,
        pool.size,
        JSON.stringify(supported),
        probe.browser ?? null,
        at,
      )
    const after = this.browserSupport(pool)
    if (before?.join(',') !== after?.join(','))
      this.log(
        after == null || after.length === 0
          ? `The ${pool.name} pool's machines found no browser`
          : `The ${pool.name} pool's machines offer ${setNames(after)} browsers`,
      )
  }

  /**
   * Drops each probe record whose pool is gone or now starts machines of
   * another image or size: its machines' next probe records it again.
   */
  pruneProbes(): void {
    const pools = new Map(this.pools().map((pool) => [pool.name, pool]))
    const stale = (
      this.db
        .prepare('SELECT pool,image,size FROM pool_browser_probes')
        .all() as Array<Pick<ProbeRow, 'pool' | 'image' | 'size'>>
    )
      .filter((row) => {
        const pool = pools.get(row.pool)
        return (
          pool == null || pool.image !== row.image || pool.size !== row.size
        )
      })
      .map((row) => row.pool)
    if (stale.length === 0) return
    this.db
      .prepare(
        'DELETE FROM pool_browser_probes WHERE pool IN (SELECT value FROM json_each(?))',
      )
      .run(JSON.stringify(stale))
  }

  /**
   * The sets a pool's machines' probe last supported, least capable
   * first, on its current image and size; undefined before any probe, and
   * for a record that found no browser once no machine made before it is
   * live.
   */
  browserSupport(pool: PoolSetting): BrowserSet[] | undefined {
    const record = probeRecord(
      pool,
      this.db
        .prepare('SELECT * FROM pool_browser_probes WHERE pool=?')
        .get(pool.name) as ProbeRow | undefined,
    )
    if (record == null) return undefined
    // A record that found no browser holds while a machine made before it
    // lives; once they are gone the pool is tried again, so demand starts
    // one machine to probe, and its own probe decides.
    if (
      record.supported.length === 0 &&
      !this.machines(pool.name).some(
        (machine) => machine.browsers === 1 && machine.created_at <= record.at,
      )
    )
      return undefined
    return record.supported
  }

  /**
   * Why a browser pool whose counts offer a set is ruled out for it by its
   * probe record; undefined when it is not (no record yet, or its machines
   * still offer the set) or its counts do not offer the set at all.
   */
  ruledOut(pool: PoolSetting, set: BrowserSet): string | undefined {
    return pool.browsers == null
      ? undefined
      : probeRuledOut(pool.name, pool.browsers, this.browserSupport(pool), set)
  }

  /** A saved pool's warnings: the sets it asks for that its probe record does not support. */
  saveWarnings(pool: PoolSetting): string[] {
    return pool.browsers == null
      ? []
      : probeWarnings(pool.name, pool.browsers, this.browserSupport(pool))
  }

  /**
   * The pools with a build machine creating or pairing that, as it was made,
   * `takes` what asks, whatever its pool is set to now, in one read of the state index; with an owner, also
   * those started for that stage alone.
   */
  private startingPools(
    takes: (pool: PoolOffer) => boolean,
    owner?: string,
  ): {
    pools: Set<string>
    owned: Set<string>
  } {
    const rows = this.db
      .prepare(
        "SELECT id,pool,account,image,size,browsers,made_with FROM cloud_machines WHERE state IN ('creating','pairing') AND browsers=0",
      )
      .all() as unknown as Array<MadeRow & Pick<MachineRow, 'id' | 'pool'>>
    // A machine made (or gone) is no longer started for a stage.
    if (this.startedFor.size > 0) {
      const live = new Set(rows.map((row) => row.id))
      for (const id of this.startedFor.keys())
        if (!live.has(id)) this.startedFor.delete(id)
    }
    // Each read of the pools parses the whole setting, and every waiting
    // stage asks each second: read once, and only when a machine boots.
    const pools = new Map(
      rows.length === 0 ? [] : this.pools().map((pool) => [pool.name, pool]),
    )
    const serving = rows.filter((row) => {
      const pool = pools.get(row.pool)
      // One whose pool is gone is destroyed, not paired.
      return pool != null && takes(this.poolThen(row, pool))
    })
    const names = (some: Array<Pick<MachineRow, 'pool'>>): Set<string> =>
      new Set(some.map((row) => row.pool))
    return {
      pools: names(serving),
      owned: names(
        serving.filter(
          (row) => owner == null || this.startedFor.get(row.id) === owner,
        ),
      ),
    }
  }

  /**
   * Whether a machine that a selector matches is creating or pairing;
   * with an owner (`<job>/<stage>`), one started for that stage.
   */
  starting(entry: NodeSelector, owner?: string): boolean {
    return this.startingPools(this.matching(entry), owner).owned.size > 0
  }
  /** A machine's row as it is now, destroyed or not. */
  private machineRow(id: number): MachineRow | undefined {
    return this.db
      .prepare('SELECT * FROM cloud_machines WHERE id=?')
      .get(id) as MachineRow | undefined
  }

  /** The provider a pool machine was made with, by its node's fingerprint. */
  providerKindOf(fingerprint: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM cloud_machines WHERE fingerprint=? AND state<>'destroyed'",
      )
      .get(fingerprint) as MachineRow | undefined
    if (row == null) return undefined
    const account = this.accountOf(row)
    const host = hostOf(account)
    if (host != null)
      // The host's own backend, even after the pool is deleted.
      return (
        this.options.vmHostBackend?.(host) ??
        this.pool(row.pool)?.provider ??
        'tart'
      )
    return (
      (account == null ? undefined : this.options.accountProvider?.(account)) ??
      this.pool(row.pool)?.provider
    )
  }

  /**
   * Whether a node is a machine made by a pool that made test machines and
   * ran no builds, as the pool was set then.
   */
  testsOnly(fingerprint: string): boolean {
    const row = this.db
      .prepare(
        "SELECT pool,made_with FROM cloud_machines WHERE fingerprint=? AND state<>'destroyed'",
      )
      .get(fingerprint) as Pick<MachineRow, 'pool' | 'made_with'> | undefined
    if (row == null) return false
    const made = readMade(row.made_with) ?? this.pool(row.pool)
    return made != null && testsOnly(made)
  }

  /** Whether a node is one of this master's pool machines. */
  owns(fingerprint: string): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM cloud_machines WHERE fingerprint=? AND state<>'destroyed'",
        )
        .get(fingerprint) != null
    )
  }

  /** The nodes of every live pool machine that has one yet, in one read of the state index. */
  nodes(): Set<string> {
    return new Set(
      this.machines().flatMap((row) =>
        row.fingerprint == null ? [] : [row.fingerprint],
      ),
    )
  }

  /**
   * A machine that is retiring takes no new stage, nor one older than the
   * master: it is retired once idle, and its replacement runs the master's
   * release.
   */
  draining(fingerprint: string): boolean {
    const row = this.db
      .prepare(
        "SELECT * FROM cloud_machines WHERE fingerprint=? AND state<>'destroyed'",
      )
      .get(fingerprint) as MachineRow | undefined
    return (
      row != null &&
      (row.state === 'retiring' ||
        row.state === 'snapshotting' ||
        this.outdated(row) != null)
    )
  }

  /**
   * Whether a ready machine is too old for the master: it runs an older
   * Mason than the master's own release, which a new machine of its pool
   * installs. The version decides at once, without the network, so an old
   * machine takes no stage right after the master restarts on a new
   * release. It is `replaceable` once GitHub lists the release's tarball for
   * the pool's platform; a lookup that failed, or a release without that
   * tarball, keeps the old machine at work, since no new one can be made.
   */
  private outdated(
    row: MachineRow,
  ): { reason: string; replaceable: boolean } | undefined {
    if (row.state !== 'ready' || row.fingerprint == null) return undefined
    const pool = this.pool(row.pool)
    const node = this.options.registry.get(row.fingerprint)
    const github = this.options.github?.()
    if (
      pool == null ||
      node == null ||
      github == null ||
      compareSemver(node.version, github.version) >= 0
    )
      return undefined
    const reason = `It runs Mason ${node.version}; the master runs ${github.version}`
    if (!('reason' in this.installer(pool)))
      return { reason, replaceable: true }
    // No answer from GitHub yet: hold the machine until there is one.
    return this.assets.has(`${github.repository}@${github.version}`)
      ? undefined
      : { reason, replaceable: false }
  }

  start(): void {
    this.keepMade()
    // A snapshot the last master was waiting for is recorded nowhere, and
    // nothing else ends its machine: the stray sweep destroys it.
    this.db
      .prepare(
        "UPDATE cloud_machines SET state='retiring',error='The master stopped while it was snapshotted' WHERE state='snapshotting'",
      )
      .run()
    // Not after the reconciliation, which can wait minutes for Macs to stop.
    void this.options.macLimits?.read()
    void this.reconcile()
      .catch((error: unknown) =>
        this.log(`Cloud reconciliation failed: ${(error as Error).message}`),
      )
      .finally(() => {
        if (this.stopped) return
        this.timer = setInterval(() => {
          void this.tick()
        }, this.options.tickMs ?? 15_000)
        this.timer.unref()
      })
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearInterval(this.timer)
    await this.ticking
    await this.settled()
  }

  /**
   * The pools' own spend this month: machine time at each size's price,
   * plus snapshot storage. The budget's figure is `CloudSpend`'s total,
   * which adds every other source.
   */
  async spend(now = this.now()): Promise<number> {
    return await this.spendBetween(
      monthStart(now),
      Math.min(now, monthEnd(now)),
    )
  }

  private async spendBetween(start: number, end: number): Promise<number> {
    const rows = await this.spendRows(start, end)
    return rows.reduce((sum, row) => sum + row.dollars, 0)
  }

  /** The pools' spend source: the code `spend` totals, one row per machine and snapshot. */
  spendSource(): SpendSource {
    return {
      kind: 'pools',
      spends: (start): boolean =>
        this.db
          .prepare(
            'SELECT 1 FROM cloud_machines WHERE destroyed_at IS NULL OR destroyed_at>? UNION ALL SELECT 1 FROM cloud_snapshots WHERE deleted_at IS NULL OR deleted_at>? LIMIT 1',
          )
          .get(start, start) != null,
      rows: async (start, end, options): Promise<ChargedRow[]> =>
        await this.spendRows(start, end, options),
    }
  }

  /**
   * The part of each pool machine alive in the span that each project's
   * stages used: their time on it, over the longer of its time alive and
   * all of its stages' time, so stages side by side never use more than the
   * machine. The rest of it is nobody's: idle time, a deleted run's stages,
   * and a stage's attempts before its last.
   */
  projectShares(start: number, end: number): Map<number, Map<string, number>> {
    const machines = new Map<
      number,
      { alive: number; busy: number; stages: Map<string, number> }
    >()
    for (const row of this.db
      .prepare(PROJECT_TIME_SQL)
      .all(start, end) as Array<{
      machine: number
      created_at: number
      destroyed_at: number | null
      project: string
      ms: number
    }>) {
      let machine = machines.get(row.machine)
      if (machine == null)
        machines.set(
          row.machine,
          (machine = {
            alive: hoursWithin(
              row.created_at,
              row.destroyed_at ?? end,
              start,
              end,
            ),
            busy: 0,
            stages: new Map(),
          }),
        )
      const hours = row.ms / 3_600_000
      machine.busy += hours
      machine.stages.set(row.project, hours)
    }
    return new Map(
      [...machines].map(([id, { alive, busy, stages }]) => [
        id,
        new Map(
          [...stages].map(([project, hours]) => [
            project,
            hours / Math.max(alive, busy),
          ]),
        ),
      ]),
    )
  }

  private async spendRows(
    start: number,
    end: number,
    { callers = false }: SpendOptions = {},
  ): Promise<ChargedRow[]> {
    const out: ChargedRow[] = []
    // The settings are read for each account and pool once, whatever the
    // number of machines: a busy month has hundreds.
    const providers = new Map<string, CloudProvider | undefined>()
    const providerOf = (account: string): CloudProvider | undefined => {
      if (!providers.has(account))
        providers.set(account, this.providerOf(account))
      return providers.get(account)
    }
    const accounts = new Map<string, string | undefined>()
    /** A row's account: its own, or its pool's for rows made before accounts. */
    const accountOf = (row: {
      pool: string
      account: string | null
    }): string | undefined => {
      if (row.account != null) return row.account
      if (!accounts.has(row.pool))
        accounts.set(row.pool, this.pool(row.pool)?.account)
      return accounts.get(row.pool)
    }
    for (const row of this.db
      .prepare(
        `SELECT pool,account,size,browsers,created_at,destroyed_at${callers ? ',id' : ''} FROM cloud_machines WHERE created_at<? AND (destroyed_at IS NULL OR destroyed_at>?)`,
      )
      .all(end, start) as Array<{
      id?: number
      pool: string
      account: string | null
      size: string
      browsers: number
      created_at: number
      destroyed_at: number | null
    }>) {
      const account = accountOf(row)
      // A VM host's machine costs nothing, so it adds no spend row.
      if (hostOf(account) != null) continue
      // A machine whose account is gone is priced as nothing: its key cannot be asked.
      const provider = account == null ? undefined : providerOf(account)
      if (account == null || provider == null) continue
      const hours = hoursWithin(
        row.created_at,
        row.destroyed_at ?? end,
        start,
        end,
      )
      out.push({
        kind: 'pools',
        owner: `pool ${row.pool}`,
        hours,
        dollars: hours * (await provider.priceHourly(row.size)),
        item: row.pool,
        ...(row.id == null ? {} : { poolMachine: row.id }),
        account,
        category: row.browsers === 1 ? 'browserPools' : 'buildPools',
      })
    }
    const monthHours = (monthEnd(start) - start) / 3_600_000
    for (const row of this.db
      .prepare(
        'SELECT s.pool,s.account,s.size_gb,s.created_at,s.deleted_at,m.browsers FROM cloud_snapshots s LEFT JOIN cloud_machines m ON m.id=s.source_machine WHERE s.created_at<? AND (s.deleted_at IS NULL OR s.deleted_at>?)',
      )
      .all(end, start) as Array<{
      pool: string
      account: string | null
      size_gb: number
      created_at: number
      deleted_at: number | null
      browsers: number | null
    }>) {
      const account = accountOf(row)
      // A VM host's snapshot is on the host's own disk.
      if (hostOf(account) != null) continue
      const share =
        hoursWithin(row.created_at, row.deleted_at ?? end, start, end) /
        monthHours
      out.push({
        kind: 'pools',
        owner: `pool ${row.pool}`,
        dollars: share * row.size_gb * SNAPSHOT_GB_MONTH,
        item: row.pool,
        // One from before pools had accounts, its pool gone since.
        account: account ?? 'unknown',
        category: row.browsers === 1 ? 'browserPools' : 'buildPools',
      })
    }
    return out
  }

  /** The month's spend as the last pass read it: `total` with the creates' reservations, `charged` without. */
  private spent: { at: number; total: number; charged: number } | undefined
  /** The spend of a month's first ten days, read once after them. */
  private early: { month: number; dollars: number } | undefined
  /** Why the last read of `early` failed. */
  private earlyFailure: string | undefined
  /** Why the last pass could not read the spend; the budget stays closed until one can. */
  private spendFailure: string | undefined
  /** Whether a pass since the start has read the spend, or failed to. */
  private measured = false
  /** Whether the spend is not known only because no pass has read it yet. */
  budgetPending(): boolean {
    return !this.measured
  }
  /** The month's spend as the last pass found it, reservations included. */
  spentDollars(): number | undefined {
    return this.spent?.total
  }
  private monthlyBudget(): number {
    return this.options.setting()?.monthlyBudget ?? DEFAULT_MONTHLY_BUDGET
  }
  /**
   * Why the one budget is closed, as of the last pass: spent, or not read.
   * Device Farm's gate reads it too.
   */
  budgetReason(): string | undefined {
    if (this.spendFailure != null) return this.spendFailure
    const budget = this.monthlyBudget()
    // A $0 budget is spent before any pass has read the spend.
    if (budget === 0 || (this.spent != null && this.spent.total >= budget))
      return budgetSpent(budget, this.spent?.at ?? this.now())
    return undefined
  }
  /**
   * The highest share of the budget passed that warns, as of the last pass;
   * none while the spend cannot be read. It counts what is charged, not the
   * creates' reservations, which come and go within two minutes.
   */
  budgetLevel(budget = this.monthlyBudget()): BudgetLevel | undefined {
    if (this.spendFailure != null) return undefined
    // A $0 budget is spent before any pass has read the spend.
    if (budget === 0) return 100
    if (this.spent == null) return undefined
    const { at, charged } = this.spent
    return budgetLevel({
      spent: charged,
      budget,
      now: at,
      early:
        this.early?.month === monthStart(at) ? this.early.dollars : undefined,
    })
  }
  /**
   * The month the last pass measured, and the warning that stands in it with
   * its level, when one does; nothing while the spend cannot be read.
   */
  budgetStanding():
    | { at: number; warning?: { level: BudgetLevel; text: string } }
    | undefined {
    if (this.spendFailure != null) return undefined
    const budget = this.monthlyBudget()
    const level = this.budgetLevel(budget)
    const at = this.spent?.at ?? this.now()
    if (level === 100)
      return { at, warning: { level, text: budgetSpent(budget, at) } }
    if (level == null || this.spent == null) return { at }
    const spent = this.spent.charged
    return {
      at,
      warning: {
        level,
        text: budgetWarning({ spent, budget, now: at, level }),
      },
    }
  }
  /** The budget warning, for the master's notices: one line, for the highest threshold passed. */
  notice(): string | undefined {
    return this.spendFailure ?? this.budgetStanding()?.warning?.text
  }
  /**
   * What the month has been charged and what is left, in one line, as the
   * last pass read it; none while nothing is charged or it cannot be read.
   */
  budgetSummary(): string | undefined {
    if (this.spendFailure != null || this.spent == null) return undefined
    const { charged } = this.spent
    return charged > 0
      ? budgetSummary(charged, this.monthlyBudget())
      : undefined
  }

  /**
   * A stage's entry found no free node. Asks the pools matching it in order:
   * the first serving it (starting or waiting for a machine) wins, and one
   * that cannot now is passed over, named in `skipped`. A full pool is
   * passed over too while a later one can start or is starting a machine,
   * and serves only when none can. A pool with a machine already starting
   * serves before any earlier pool starts another; with an owner
   * (`<job>/<stage>`), only a machine started for that stage counts, and a
   * machine this call starts is recorded as started for it. With `start` false (a
   * later entry of the stage has a machine starting) no pool starts one,
   * and a pool that could serve answers nothing; so one stage never starts
   * machines in two pools. Undefined when no pool matches or answers; else
   * the first full pool's answer, or the last pool's, when none serves. When
   * only full pools are left, an idle machine of an earlier setting in one
   * of them makes room (`pickGivingWay`), and that pool answers.
   */
  demand(
    entry: NodeSelector,
    start = true,
    owner?: string,
  ): PoolAnswer | undefined {
    return this.ask(this.poolsFor(entry), this.matching(entry), start, owner)
  }

  /** Asks pools in order, as `demand` does. */
  private ask(
    pools: PoolSetting[],
    takes: (pool: PoolOffer) => boolean,
    start = true,
    owner?: string,
  ): PoolAnswer | undefined {
    const skipped: PoolAnswer['skipped'] = []
    const booting = this.startingPools(takes, owner)
    const starting = pools.findIndex((pool) => booting.owned.has(pool.name))
    // What it waited for when it last asked is settled by this answer.
    const asker = owner ?? 'setup'
    const entry = pools.map((pool) => pool.name).join()
    if (start) this.crowded.get(asker)?.delete(entry)
    // Its machine may boot in a pool that, saved since, no longer matches.
    if (start && starting < 0)
      for (const pool of booting.owned)
        return { pool, reason: bootingText(pool), serving: true, skipped }
    let full: PoolAnswer | undefined
    const fullPools: PoolSetting[] = []
    /** The answer when only full pools are left: the one that makes room, else the first. */
    const atFull = (answer: PoolAnswer): PoolAnswer => {
      if (!start) return answer
      const noted = this.crowded.get(asker) ?? new Map<string, string[]>()
      this.crowded.set(asker, noted)
      noted.set(
        entry,
        fullPools.map((pool) => pool.name),
      )
      const room = this.makingRoom(fullPools)
      return room == null
        ? answer
        : {
            pool: room.name,
            reason: givingWayText(room.name),
            serving: true,
            skipped: skipped.filter(({ pool }) => pool !== room.name),
          }
    }
    // Every pool's machines, counted once for the whole ask.
    let counted: ((pool: string) => PoolCount) | undefined
    const count = (pool: string): PoolCount =>
      (counted ??= this.room.count())(pool)
    let live: ((account: string) => MacCount) | undefined
    const macs = (account: string): MacCount =>
      (live ??= this.countMacs())(account)
    for (const [index, pool] of pools.entries()) {
      // Before the pool with a machine starting, a pool that could serve
      // starts nothing: the stage waits for that machine instead.
      const answer = this.demandPool(
        pool,
        start && (starting < 0 || index >= starting),
        owner,
        count,
        macs,
        booting.pools,
      )
      if (answer == null) continue
      const { full: atLimit, ...rest } = answer
      const last = index === pools.length - 1
      if (atLimit === true) {
        full ??= { pool: pool.name, ...rest, skipped: [...skipped] }
        fullPools.push(pool)
        if (last) return atFull(full)
        // A later pool of the entry may have room: the stage overflows to it.
        skipped.push({ pool: pool.name, reason: rest.reason })
        continue
      }
      if (rest.serving) return { pool: pool.name, ...rest, skipped }
      if (last)
        return full == null
          ? { pool: pool.name, ...rest, skipped }
          : atFull(full)
      skipped.push({ pool: pool.name, reason: rest.reason })
    }
    return full == null ? undefined : atFull(full)
  }

  /** The most Macs a NoMac pool's account runs at once, once NoMac has said; undefined for any other pool. */
  private mostMacs(pool: PoolSetting): number | undefined {
    return pool.provider === 'nomac'
      ? this.options.macLimits?.most(pool.account)
      : undefined
  }

  /**
   * How many more Macs a NoMac pool's account may run once those of these
   * live machines that are `going` are gone; no bound until NoMac has said
   * its limit, or for any other pool.
   */
  private macsLeft(
    pool: PoolSetting,
    machines: MachineRow[],
    going: Map<number, string>,
  ): number {
    const most = this.mostMacs(pool)
    if (most == null) return Infinity
    return (
      most -
      machines.filter(
        (row) =>
          this.accountOf(row) === pool.account &&
          !this.retiring.has(row.id) &&
          !going.has(row.id),
      ).length
    )
  }

  /**
   * Each account's live Macs, whichever pool made them, in one read of the
   * state index. One being stopped counts until it is gone, as NoMac
   * counts it.
   */
  private countMacs(): (account: string) => MacCount {
    const counts = new Map<string, MacCount>()
    for (const row of this.machines()) {
      const account = this.accountOf(row)
      if (account == null) continue
      const count = counts.get(account) ?? noMacs()
      count.live++
      count.pools.add(row.pool)
      if (row.state === 'creating' || row.state === 'pairing') count.starting++
      counts.set(account, count)
    }
    return (account) => counts.get(account) ?? noMacs()
  }

  /** What a pool's new machine is: `<provider> on <host>, <image>, <size>`. */
  private machineText(pool: PoolSetting): string {
    const host = hostOf(pool.account)
    const where =
      host == null
        ? pool.region
        : (this.options.registry.get(host)?.name ?? host)
    return `${pool.provider} on ${where}, ${pool.image}, ${pool.size}`
  }

  /**
   * Why a pool cannot start a machine now, before its installer and its
   * machines are looked at: backed off, the budget spent (a paid pool's),
   * its account or VM host gone, its host offline, or its host not yet
   * reconciled (which still serves: a machine comes once it is).
   * Undefined when nothing holds it back.
   */
  poolGate(
    pool: PoolSetting,
  ): { reason: string; serving: boolean } | undefined {
    const backoff = this.backoff.get(pool.name)
    if (backoff != null && backoff.until > this.now())
      return { reason: backoff.reason, serving: false }
    // A VM host's machines cost nothing: the budget does not hold them back.
    const budget = onVmHost(pool) ? undefined : this.budgetReason()
    if (budget != null) return { reason: budget, serving: false }
    if (this.providerOf(pool.account) == null)
      return {
        reason: onVmHost(pool)
          ? this.hostRegistered(pool.account)
            ? `The ${pool.name} pool's VM host ${this.options.registry.get(hostOf(pool.account)!)?.name ?? hostOf(pool.account)} reports no VMs yet`
            : `The ${pool.name} pool's VM host ${hostOf(pool.account)} is gone`
          : `The ${pool.name} pool's cloud account ${pool.account} is gone: add it on the Cloud page`,
        serving: false,
      }
    // An offline host's pool waits for it: a create could not reach it.
    const host = hostOf(pool.account)
    if (host != null && this.options.registry.link(host) == null)
      return {
        reason: `The ${pool.name} pool's VM host ${this.options.registry.get(host)?.name ?? host} is offline`,
        serving: false,
      }
    // A reconcile would take a VM being made for one it has no record of.
    if (this.unreconciled.has(pool.account))
      return {
        reason: `Waiting to reconcile the ${pool.name} pool's VM host ${this.options.registry.get(host!)?.name ?? host!}`,
        serving: true,
      }
    return undefined
  }

  /**
   * One pool asked for a machine: starts one when it has room; answers why
   * the stage waits, and whether the pool serves it or cannot now. Not
   * allowed to start one, a pool that could serve answers nothing.
   */
  private demandPool(
    pool: PoolSetting,
    start: boolean,
    owner: string | undefined,
    count: (pool: string) => PoolCount,
    macs: (account: string) => MacCount,
    booting: Set<string>,
  ):
    | {
        reason: string
        serving: boolean
        starting?: string
        /** At its machine limit, all of them busy or starting. */
        full?: boolean
      }
    | undefined {
    const gate = this.poolGate(pool)
    if (gate != null) return gate
    if (!start) return undefined
    const installer = this.installer(pool)
    // A release still being checked serves once GitHub answers: wait for it.
    if ('reason' in installer)
      return { reason: installer.reason, serving: installer.pending }
    if (booting.has(pool.name))
      return {
        reason: bootingText(pool.name),
        serving: true,
      }
    // Its test machines share its maximum.
    const { machines, tests } = count(pool.name)
    if (machines + tests >= pool.maxNodes)
      return {
        reason: `The ${pool.name} pool is at its ${pool.maxNodes}-machine limit`,
        serving: true,
        full: true,
      }
    // So do all the pools of a NoMac account share the account's. With no Mac
    // of its own to wait for (one being wiped is one, and so is one on the
    // account the pool had before), other pools hold it back, and the stage
    // goes on, to its next entry too.
    const held = (): { serving: boolean; full: boolean } => {
      const own = machines > 0 || macs(pool.account).pools.has(pool.name)
      return { serving: own, full: own }
    }
    const most = this.mostMacs(pool)
    if (most != null && macs(pool.account).live >= most)
      return {
        reason: `The ${pool.name} pool waits: ${macsFull(most)}`,
        ...held(),
      }
    if (
      pool.provider === 'nomac' &&
      macs(pool.account).starting >= NOMAC_WAITING_STARTS
    )
      return {
        reason: `The ${pool.name} pool waits: ${MACS_WAITING}`,
        ...held(),
      }
    void this.create(pool, installer, owner)
    return {
      reason: `Starting a ${pool.name} machine`,
      serving: true,
      starting: this.machineText(pool),
    }
  }

  /**
   * Starts the browser pool machines that waiting leases need, and says
   * what each set's waiters wait for. `demand` has, per set, the waiters
   * (`waiting`) and those allowed to start a paid machine (`paidWaiting`);
   * `listed` says whether the mesh view already lists a node's browsers.
   *
   * The sets are walked from the most capable to the least, each through
   * the pools whose own counts offer it, in listed order; a pool its probe
   * record rules out is skipped with the record's reason. A pool's machines
   * being made, pairing, or ready but not yet listed (and not claimed by
   * their retire, which drains them first) are coming. Those in their last
   * 10 minutes are not, as they are pushed no browser, nor is an idle one of
   * an earlier setting not listed though it paired `LISTING_MS` ago or
   * longer. Their browsers, at the pool's effective counts, are counted on
   * first, each once, so a set's waiters leave out what a more capable
   * set's already count on, and the spare browsers of machines started for
   * a more capable set count toward the less capable ones. A pool then starts
   * enough machines for the rest (a paid pool, for the paid waiters left),
   * up to its `maxNodes`; the rest overflows to the next pool. A pool
   * that cannot start answers its gate's reason. Each set with waiters
   * gets one answer: what holds its last waiters back when some are left
   * over, else the last pool they wait on. Waiters left over at pools that
   * are full ask for idle machines of an earlier setting to make room
   * (`pickGivingWay`).
   */
  browserDemand(
    demand: BrowserDemand,
    listed: (fingerprint: string) => boolean,
  ): Partial<Record<BrowserSet, BrowserDemandAnswer>> {
    const out: Partial<Record<BrowserSet, BrowserDemandAnswer>> = {}
    this.crowdedSets = []
    this.countedOn.clear()
    const pools = this.pools().filter(isBrowserPool)
    // Each pool's state across the sets: its spare coming browsers, its
    // live machines, and the machines this call started.
    interface PoolState {
      effective: BrowserCounts
      spare: BrowserCounts
      live: number
      started: number
      gate?: { reason: string } | Installer
    }
    const states = new Map<string, PoolState>()
    // Each NoMac account's Macs, with those this call starts.
    const macs = new Map<string, MacCount>()
    let countedMacs: ((account: string) => MacCount) | undefined
    const macsOf = (account: string): MacCount => {
      let count = macs.get(account)
      if (count == null) {
        count = { ...(countedMacs ??= this.countMacs())(account) }
        macs.set(account, count)
      }
      return count
    }
    let count: ((pool: string) => PoolCount) | undefined
    const stateOf = (
      pool: PoolSetting & { browsers: BrowserCounts },
    ): PoolState => {
      let state = states.get(pool.name)
      if (state != null) return state
      const effective = effectiveCounts(
        pool.browsers,
        this.browserSupport(pool),
      )
      const machines = this.machines(pool.name)
      const now = this.now()
      // A ready machine its retire has claimed is draining or drained, and
      // one in its last 10 minutes is pushed no browser: the view lists none
      // of their browsers, and none of them is coming.
      const coming = machines.filter((machine) => {
        if (machine.browsers !== 1) return false
        const life = this.lifeOf(machine, pool)
        if (life != null && life.end - now < END_OF_LIFE_MS) return false
        if (machine.state === 'creating' || machine.state === 'pairing')
          return true
        return (
          machine.state === 'ready' &&
          !this.retiring.has(machine.id) &&
          (machine.fingerprint == null ||
            (!listed(machine.fingerprint) &&
              !(
                now - (machine.ready_at ?? machine.created_at) >= LISTING_MS &&
                this.earlier(machine, pool) &&
                !this.options.busy(machine.fingerprint)
              )))
        )
      })
      for (const machine of coming) this.countedOn.add(machine.id)
      const counted = (count ??= this.room.count())(pool.name)
      const spare = {} as BrowserCounts
      for (const set of BROWSER_SETS)
        spare[set] = effective[set] * coming.length
      state = {
        effective,
        spare,
        // Counted as demandPool counts them.
        live: counted.machines + counted.tests,
        started: 0,
      }
      states.set(pool.name, state)
      return state
    }
    for (const set of [...BROWSER_SETS].reverse()) {
      const asked = demand[set]
      if (asked == null || asked.waiting <= 0) continue
      let need = asked.waiting
      let paid = Math.min(asked.paidWaiting, need)
      let served: BrowserDemandAnswer | undefined
      let held: BrowserDemandAnswer | undefined
      const full: PoolSetting[] = []
      for (const pool of pools) {
        if (need === 0) break
        if (pool.browsers == null || servingCount(pool.browsers, set) === 0)
          continue
        const ruledOut = this.ruledOut(pool, set)
        if (ruledOut != null) {
          held ??= { pool: pool.name, reason: ruledOut }
          continue
        }
        const state = stateOf(pool as PoolSetting & { browsers: BrowserCounts })
        const counted = takeBrowsers(state.spare, set, need)
        if (counted > 0) {
          need -= counted
          paid = Math.min(paid, need)
          served = {
            pool: pool.name,
            reason:
              state.started > 0
                ? startingText(pool.name, state.started)
                : `Waiting for a ${pool.name} machine to start`,
          }
        }
        if (need === 0) break
        // A paid machine starts only for a waiter allowed to start one.
        const wanted = onVmHost(pool) ? need : paid
        if (wanted === 0) {
          held ??= {
            pool: pool.name,
            reason: `Starting a ${pool.name} machine needs the testDevices.cloud permission`,
          }
          continue
        }
        state.gate ??= this.poolGate(pool) ?? this.installer(pool)
        if ('reason' in state.gate) {
          held ??= { pool: pool.name, reason: state.gate.reason }
          continue
        }
        const perMachine = servingCount(state.effective, set)
        const machines = Math.ceil(wanted / perMachine)
        // A NoMac account has its own limit, which its pools share, and a
        // bound on the starts that wait for a Mac.
        const most = this.mostMacs(pool)
        const account =
          pool.provider === 'nomac' ? macsOf(pool.account) : undefined
        const room = pool.maxNodes - state.live
        const starts = Math.max(
          0,
          Math.min(
            machines,
            room,
            account == null
              ? Infinity
              : Math.min(
                  (most ?? Infinity) - account.live,
                  NOMAC_WAITING_STARTS - account.starting,
                ),
          ),
        )
        for (let index = 0; index < starts; index++) {
          void this.create(pool, state.gate)
          state.live++
          state.started++
          if (account != null) {
            account.live++
            account.starting++
          }
          for (const other of BROWSER_SETS)
            state.spare[other] += state.effective[other]
        }
        if (starts > 0) {
          const taken = takeBrowsers(state.spare, set, need)
          need -= taken
          paid = Math.min(Math.max(0, paid - taken), need)
          served = {
            pool: pool.name,
            reason: startingText(pool.name, state.started),
          }
        }
        if (starts < machines) {
          full.push(pool)
          held ??= {
            pool: pool.name,
            reason:
              starts >= room
                ? `The ${pool.name} pool is at its ${pool.maxNodes}-machine limit`
                : most != null && account != null && account.live >= most
                  ? `The ${pool.name} pool waits: ${macsFull(most)}`
                  : `The ${pool.name} pool waits: ${MACS_WAITING}`,
          }
        }
        // The waiters left may not start a paid machine.
        else if (need > 0 && !onVmHost(pool))
          held ??= {
            pool: pool.name,
            reason: `Starting a ${pool.name} machine needs the testDevices.cloud permission`,
          }
      }
      // No paid machine starts for a waiter that may not ask for one.
      const crowded = full.filter((pool) => paid > 0 || onVmHost(pool))
      if (need > 0 && crowded.length > 0) {
        this.crowdedSets.push({
          set,
          need,
          paid,
          pools: crowded.map((pool) => ({
            name: pool.name,
            paid: !onVmHost(pool),
            effective: states.get(pool.name)!.effective,
          })),
        })
        const room = this.makingRoom(crowded)
        if (room != null)
          held = { pool: room.name, reason: givingWayText(room.name) }
      }
      const answer = need > 0 ? (held ?? served) : (served ?? held)
      if (answer != null) out[set] = answer
    }
    return out
  }

  /**
   * A job's setup when no node for setup is connected: a master whose only
   * such nodes are cloud machines starts one from the cheapest pool whose
   * machines are labelled for setup and that has room.
   */
  setupDemand(): string | undefined {
    return this.setupAnswer()?.reason
  }

  /** `setupDemand`'s pool and its whole answer, for setup's placement log. */
  setupAnswer(): PoolAnswer | undefined {
    const setsUp = (entry: PoolOffer): boolean =>
      !isBrowserPool(entry) && entry.labels.includes(SETUP_LABEL)
    const pools = this.cheapestFirst(this.pools().filter(setsUp))
    // A Linux machine is cheaper and quicker for a setup than a Mac: a
    // NoMac Mac, or a macOS VM that may pull tens of GB and takes one of
    // its host's two macOS slots. So the Macs come last, whatever they cost.
    return this.ask(
      [
        ...pools.filter((entry) => !poolMakesMacs(entry)),
        ...pools.filter(poolMakesMacs),
      ],
      setsUp,
    )
  }

  /**
   * A stream to a machine's link port: a NoMac Mac's by its
   * `nomac:<session>` host, a VM's by its `vm:<name>`, through its host.
   */
  async tunnel(host: string, port: number): Promise<Duplex> {
    if (host.startsWith('vm:')) {
      const row = this.vmRow(host)
      const provider =
        row == null ? undefined : this.providerOf(this.accountOf(row))
      if (!(provider instanceof VmHostProvider))
        throw new Error(`No VM host machine for ${host}`)
      return provider.tunnel(host.slice('vm:'.length), port)
    }
    const session = host.replace(/^nomac:/, '')
    const row = this.db
      .prepare(
        'SELECT * FROM cloud_machines WHERE provider_id=? ORDER BY id DESC',
      )
      .get(session) as MachineRow | undefined
    const provider =
      row == null ? undefined : this.providerOf(this.accountOf(row))
    if (!(provider instanceof NoMac))
      throw new Error(`No NoMac machine for ${host}`)
    return await provider.tunnel(session, port)
  }

  /** The fingerprint of the VM host a `vm:<name>` machine runs on; undefined for no such machine. */
  vmHostOf(host: string): string | undefined {
    const row = this.vmRow(host)
    return row == null ? undefined : hostOf(this.accountOf(row))
  }

  /** The newest machine whose VM is `vm:<name>`. */
  private vmRow(host: string): MachineRow | undefined {
    if (!host.startsWith('vm:')) return undefined
    return this.db
      .prepare(
        'SELECT * FROM cloud_machines WHERE provider_id=? ORDER BY id DESC',
      )
      .get(host.slice('vm:'.length)) as MachineRow | undefined
  }

  /**
   * A pool machine's VNC console, by the machine's ID or its VM's name: its
   * password, and a stream to it through the machine's host. Only a VM
   * host's machines have one.
   */
  async vnc(
    poolName: string,
    machine: string,
  ): Promise<{ name: string; password: string; stream: () => Duplex }> {
    const pool = this.pool(poolName)
    if (pool == null) throw new PoolMachineMissing(`No pool named ${poolName}`)
    const row = this.machines(pool.name).find(
      (entry) => String(entry.id) === machine || entry.provider_id === machine,
    )
    if (row?.provider_id == null)
      throw new PoolMachineMissing(
        `No machine ${machine} in the ${poolName} pool`,
      )
    const provider = this.providerOf(this.accountOf(row))
    // The machine is there, but has no console: a conflict, not a 404.
    if (!(provider instanceof VmHostProvider))
      throw new Error(`The ${poolName} pool's machines have no screen to share`)
    const { password, stream } = await provider.vnc(row.provider_id)
    return { name: row.provider_id, password, stream }
  }

  /** GitHub release assets by `repository@version`, refreshed every ten minutes. */
  private readonly assets = new Map<
    string,
    { at: number; names?: string[]; error?: string }
  >()
  private readonly fetching = new Set<string>()

  /**
   * The master's own release on GitHub, which a new machine installs as the
   * public install command does, or why it cannot: `pending` while GitHub
   * has not answered yet, which a later pass sees.
   */
  private installer(
    pool: PoolSetting,
  ): Installer | { reason: string; pending: boolean } {
    const platform = poolPlatform(pool, this.hostArch(pool))
    const github = this.options.github?.()
    if (github == null)
      return {
        reason:
          'This master runs no GitHub release of Mason, so cloud machines have none to install',
        pending: false,
      }
    const key = `${github.repository}@${github.version}`
    const known = this.assets.get(key)
    const stale =
      known == null ||
      this.now() - known.at >= (known.error == null ? 600_000 : 60_000)
    if (stale && !this.fetching.has(key)) {
      this.fetching.add(key)
      void (this.options.releaseAssets ?? gitHubReleaseAssets)(
        github.repository,
        github.version,
      )
        .then(
          (names) => this.assets.set(key, { at: this.now(), names }),
          (error: unknown) =>
            this.assets.set(key, {
              at: this.now(),
              error: (error as Error).message,
            }),
        )
        .finally(() => this.fetching.delete(key))
    }
    if (known == null)
      return {
        reason: `Checking release v${github.version} on GitHub for ${pool.name} machines`,
        pending: true,
      }
    if (known.names == null)
      return {
        reason: `Cannot read release v${github.version} of ${github.repository} on GitHub for ${pool.name} machines: ${known.error}`,
        pending: false,
      }
    if (!known.names.includes(`mason-${github.version}-${platform}.tar.gz`))
      return {
        reason: `Release v${github.version} of ${github.repository} has no ${platform} tarball for ${pool.name} machines`,
        pending: false,
      }
    return github
  }

  /** Regions, sizes and images an account's provider offers, cached for ten minutes. */
  private readonly catalogs = new Map<
    string,
    { at: number; catalog: Catalog }
  >()
  async catalog(account: string): Promise<Catalog | undefined> {
    const provider = this.providerOf(account)
    if (provider?.catalog == null) return undefined
    const cached = this.catalogs.get(account)
    if (cached != null && this.now() - cached.at < 600_000)
      return cached.catalog
    const catalog = await provider.catalog()
    this.catalogs.set(account, { at: this.now(), catalog })
    return catalog
  }

  /**
   * First-boot data: install the master's own release of Mason from GitHub
   * (a clone of the pool's snapshot already has it), then pair with the
   * material the master made.
   */
  userData(
    installer: Installer,
    pairing: string,
    slots: number,
    browsers = false,
  ): string {
    const port = this.options.linkPort ?? 9310
    return `#!/bin/bash
set -euo pipefail
${INSTALL_GIT}
${browsers ? `${INSTALL_BROWSER_LIBS}\n${ALLOW_CHROMIUM_USERNS}\n` : ''}${installRelease(installer, 'root')}
umask 077
cat > /root/mason-pairing.json <<'MASON_PAIRING'
${pairing}
MASON_PAIRING
mason worker --install --pairing-file /root/mason-pairing.json --link-port ${port} --listen 0.0.0.0 --slots ${slots}
# Mason ${installer.version}
`
  }

  /**
   * A NoMac Mac's first boot, run as a NoMac job once the Mac is ready:
   * Mason installed for the user from the master's GitHub release, and the worker run
   * as a NoMac service that keeps it going between commands. Tool caches sit
   * on the account's drive, which NoMac keeps between sessions.
   */
  nomacUserData(installer: Installer, pairing: string, slots: number): string {
    const install = `curl -fsSL https://github.com/${installer.repository}/releases/latest/download/install.sh -o ~/mason-install.sh
bash ~/mason-install.sh --user --version ${installer.version}`
    // The release's install.sh may predate making ~/.mason, the worker's
    // data directory, private.
    return `set -euo pipefail
mkdir -p ~/.mason
chmod 700 ~/.mason
${install}
rm -f ~/mason-install.sh
mkdir -p ~/drive/mason-cache
umask 077
cat > ~/mason-pairing.json <<'MASON_PAIRING'
${pairing}
MASON_PAIRING
nomac-service start mason-worker -- ~/.local/bin/mason worker --pairing-file ~/mason-pairing.json --listen 127.0.0.1 --link-port 9310 --slots ${slots}
# Mason ${installer.version}
`
  }

  /**
   * A macOS VM's first boot, run over SSH as the image's account (who has
   * passwordless sudo): Mason installed as root in /opt/mason from the
   * master's GitHub release (a clone of the pool's snapshot already has it),
   * then the worker installed as the account's LaunchAgent, with its data in
   * ~/.mason, and with the privileged helper, which root runs only from
   * files that root alone can change. A VM made from the pool's snapshot
   * still runs the worker it retired with: it is stopped first, and the
   * install waits until launchd has let it go, since a bootstrap straight
   * after a bootout fails with "Bootstrap failed: 5". A snapshot made by Mason 2.17 or earlier has
   * Mason in the account's home: those programs go, and the data stays.
   */
  macUserData(installer: Installer, pairing: string, slots: number): string {
    const port = this.options.linkPort ?? 9310
    return `set -euo pipefail
worker="gui/$(id -u)/app.mason.worker"
if launchctl print "$worker" >/dev/null 2>&1; then
  sudo -n launchctl bootout "$worker" || true
  for _ in $(seq 1 60); do
    launchctl print "$worker" >/dev/null 2>&1 || break
    sleep 1
  done
fi
sudo -n rm -rf "$HOME/.mason/app"
rm -f ~/.local/bin/mason ~/.local/bin/masond
mkdir -p ~/.mason
chmod 700 ~/.mason
${installRelease(installer, 'sudo')}
umask 077
cat > ~/mason-pairing.json <<'MASON_PAIRING'
${pairing}
MASON_PAIRING
sudo -n /usr/local/bin/mason worker --install --pairing-file "$HOME/mason-pairing.json" --link-port ${port} --listen 0.0.0.0 --slots ${slots}
# Mason ${installer.version}
`
  }

  private async create(
    pool: PoolSetting,
    installer: Installer,
    owner?: string,
  ): Promise<void> {
    const provider = this.providerOf(pool.account)
    if (provider == null) return
    const now = this.now()
    let made: { id: number; wan?: MachineSpec['wan'] }
    try {
      // The row and its public address are written together, or neither.
      made = this.options.master.transaction(() => {
        const id = Number(
          this.db
            .prepare(
              "INSERT INTO cloud_machines(pool,account,state,size,image,created_at,browsers,made_with) VALUES(?,?,'creating',?,?,?,?,?)",
            )
            .run(
              pool.name,
              pool.account,
              pool.size,
              pool.image,
              now,
              isBrowserPool(pool) ? 1 : 0,
              JSON.stringify(madeBy(pool)),
            ).lastInsertRowid,
        )
        return pool.publicIp === true
          ? {
              id,
              wan: {
                ip: this.lease(pool, id),
                inbound: 'pool' as const,
                // The VM's rules open the ports its machine and the mesh use.
                ports: {
                  link: this.options.linkPort ?? 9310,
                  mesh: this.options.meshPort ?? 9330,
                },
              },
            }
          : { id }
      })
    } catch (error) {
      if (!(error instanceof NoFreeAddress)) throw error
      this.refused(pool, new ProviderError(error.message, 'capacity'))
      return
    }
    const { id, wan } = made
    if (owner != null) this.startedFor.set(id, owner)
    // A NoMac session's idempotency key is its name, and a VM host lists
    // this master's VMs by theirs: this master's own.
    const name =
      pool.provider === 'nomac' || onVmHost(pool)
        ? poolVmName(this.options.masterId, pool.name, id)
        : `mason-${pool.name}-${id}`
    if (onVmHost(pool))
      this.named.set(name, { pool: pool.name, machine: id, held: [] })
    const certificate = createCertificate([name])
    const secret = randomBytes(32).toString('base64url')
    this.pending.set(id, {
      certificateHash: certificateHash(certificate.cert),
      secret,
    })
    const pairing = JSON.stringify({
      cert: certificate.cert,
      key: certificate.key,
      secret,
    })
    try {
      // A snapshot of another base image (the pool's image changed) is
      // dropped: its machines would run the old system.
      const stale = this.db
        .prepare(
          'SELECT id,provider_id,image FROM cloud_snapshots WHERE pool=? AND (account IS NULL OR account=?) AND deleted_at IS NULL AND image IS NOT NULL AND image<>?',
        )
        .all(pool.name, pool.account, pool.image) as Array<{
        id: number
        provider_id: string
        image: string
      }>
      for (const old of stale) {
        // One not deleted now is asked again by each pass's sweep.
        try {
          await provider.deleteSnapshot(old.provider_id)
        } catch (error) {
          this.log(
            `The ${pool.name} snapshot of ${old.image} was not deleted: ${(error as Error).message}`,
          )
          continue
        }
        this.db
          .prepare('UPDATE cloud_snapshots SET deleted_at=? WHERE id=?')
          .run(this.now(), old.id)
        this.log(
          `Deleted the ${pool.name} snapshot of ${old.image}: the pool now starts from ${pool.image}`,
        )
      }
      // The pool's snapshot when the provider still has it; the base image otherwise.
      let snapshot = this.db
        .prepare(
          'SELECT id,provider_id FROM cloud_snapshots WHERE pool=? AND (account IS NULL OR account=?) AND deleted_at IS NULL AND (image IS NULL OR image=?) ORDER BY id DESC LIMIT 1',
        )
        .get(pool.name, pool.account, pool.image) as
        | { id: number; provider_id: string }
        | undefined
      if (
        snapshot != null &&
        !(await provider.hasSnapshot(snapshot.provider_id))
      ) {
        this.db
          .prepare('UPDATE cloud_snapshots SET deleted_at=? WHERE id=?')
          .run(this.now(), snapshot.id)
        this.log(
          `The ${pool.name} snapshot is gone; starting from the base image`,
        )
        snapshot = undefined
      }
      const machine = await provider.create({
        name,
        region: pool.region,
        size: pool.size,
        image: snapshot?.provider_id ?? pool.image,
        tags: [TAG, this.tag(), `${this.tag()}-${pool.name}`],
        userData:
          pool.provider === 'nomac'
            ? this.nomacUserData(installer, pairing, pool.slots)
            : poolMakesMacs(pool)
              ? this.macUserData(installer, pairing, pool.slots)
              : this.userData(
                  installer,
                  pairing,
                  pool.slots,
                  isBrowserPool(pool),
                ),
        ...(pool.provider === 'nomac' ? { limits: nomacLimits(pool) } : {}),
        ...(wan == null ? {} : { wan }),
      })
      this.db
        .prepare(
          "UPDATE cloud_machines SET provider_id=?,state='pairing',from_snapshot=? WHERE id=?",
        )
        .run(machine.id, snapshot?.id ?? null, id)
      // Pairing is timed from here: a VM host's create can pull an image for hours.
      const material = this.pending.get(id)
      if (material != null) material.since = this.now()
      const from =
        snapshot == null ? pool.image : `snapshot ${snapshot.provider_id}`
      this.log(`Created ${name} from ${from}`)
      this.emit(pool.name, id, `created ${name} from ${from}`)
      // Its first boot's events, which its provider may have sent first.
      const made = this.named.get(name)
      if (made?.held != null) {
        const held = made.held
        delete made.held
        for (const text of held) this.emit(pool.name, id, text)
      }
    } catch (error) {
      this.pending.delete(id)
      const message = (error as Error).message
      // A VM host goes on with a create whose link dropped mid-request; a
      // provider's own refusal (no room, or the host offline before the
      // request left) made nothing.
      const mayBeMade = onVmHost(pool) && !(error instanceof ProviderError)
      if (mayBeMade && wan != null)
        this.sweepMade(id, name, pool.account, message)
      else this.destroyed(id, 'create-failed', message)
      if (mayBeMade) {
        if (wan == null) this.strays.set(name, { account: pool.account })
        await this.sweepStrays((account) => account === pool.account)
      }
      this.refused(pool, error, id)
    }
  }

  /**
   * Leases a public address of the pool's host to a new machine, in the
   * transaction that writes its row; throws `NoFreeAddress` when none is
   * free.
   */
  private lease(pool: PoolSetting, id: number): string {
    const host = hostOf(pool.account)
    const addresses = this.options.hostAddresses?.()
    if (host == null || addresses == null)
      throw new NoFreeAddress(`${pool.name} has no VM host to lease from`)
    try {
      return addresses.lease(host, poolHolder(id))
    } catch (error) {
      if (!(error instanceof NoFreeAddress)) throw error
      throw new NoFreeAddress(
        `No public address of ${addresses.hostName(host) ?? host} is free`,
      )
    }
  }

  /** A pool waits after its provider refused or failed a new machine, saying why. */
  private refused(pool: PoolSetting, error: unknown, machine?: number): void {
    const reason =
      error instanceof ProviderError
        ? `The cloud provider refused a new ${pool.name} machine (${error.kind}): ${error.message}`
        : `Could not create a ${pool.name} machine: ${(error as Error).message}`
    if (
      error instanceof ProviderError &&
      error.code === 'session_limit_reached'
    )
      this.options.macLimits?.reached(pool.account)
    this.backOff(pool.name, machine, refusalBackoff(error), reason)
    this.log(reason)
  }

  /**
   * A machine is gone (or was never made): its row is `destroyed`, with
   * why when given, and its public address, if it held one, is free again
   * in the same transaction. Only a machine still `retiring` when `only`
   * says so.
   */
  private destroyed(
    id: number,
    via: LeaseReleaseVia,
    why?: string,
    only?: 'retiring',
  ): void {
    this.forget(id)
    this.wiping.delete(id)
    this.options.master.transaction(() => {
      this.db
        .prepare(
          `UPDATE cloud_machines SET state='destroyed',destroyed_at=?${why == null ? '' : ',error=?'} WHERE id=?${only == null ? '' : " AND state='retiring'"}`,
        )
        .run(this.now(), ...(why == null ? [] : [why]), id)
      this.options.hostAddresses?.()?.release(poolHolder(id), via)
    })
  }

  /**
   * A VM host's machine whose create may have made its VM, or be making
   * it still, with its public address's MAC: the row stays `retiring` under
   * the VM's name, counted and holding the address, until the stray sweep
   * has destroyed it; its lease is then released `create-failed`, which the
   * row keeps across a restart.
   */
  private sweepMade(
    id: number,
    name: string,
    account: string,
    why: string,
  ): void {
    this.db
      .prepare(
        "UPDATE cloud_machines SET state='retiring',provider_id=?,error=?,release_via='create-failed' WHERE id=?",
      )
      .run(name, why, id)
    this.strays.set(name, { account, row: id, via: 'create-failed' })
  }

  /** Whether a pool machine holds one of a VM host's public addresses. */
  private leases(id: number): boolean {
    return this.options.hostAddresses?.()?.addressOf(poolHolder(id)) != null
  }

  /**
   * Destroys the machines failed creates may have left and those whose
   * destroy failed when they retired, each once its provider answers. A
   * retired machine's row is destroyed with it, only once the destroy
   * succeeds (a machine already gone is a success); until then it counts
   * toward the pool's Max machines and the month's spend. A provider that
   * refuses for good (a revoked token) is asked again an hour later. A
   * master that restarted finds those rows still `retiring`. A cloud
   * account removed from the master has no provider to ask: its machines
   * are written off, rows destroyed, and stay with the provider. A VM
   * host's reconcile leaves it the VMs and snapshots the master has no
   * record of. `mine` picks the accounts this sweep asks: the pass's own,
   * one VM host's in its lane, or by default every account. A NoMac Mac is
   * asked for in its own lane (`startMac`).
   */
  private async sweepStrays(
    mine: (account: string) => boolean = () => true,
  ): Promise<void> {
    for (const row of this.machines())
      if (
        row.state === 'retiring' &&
        row.provider_id != null &&
        !this.retiring.has(row.id) &&
        !this.strays.has(row.provider_id)
      ) {
        const account = this.accountOf(row)
        if (account != null && mine(account))
          this.strays.set(row.provider_id, {
            account,
            row: row.id,
            ...(row.release_via == null ? {} : { via: row.release_via }),
          })
      }
    // A provider that is offline, rate-limited or whose link dropped is
    // asked once a pass.
    const waiting = new Set<string>()
    for (const [name, stray] of this.strays) {
      const { account, row } = stray
      if (
        !mine(account) ||
        waiting.has(account) ||
        (stray.after ?? 0) > this.now()
      )
        continue
      const provider = this.providerOf(account)
      // A VM host whose facts are not back yet still has its VMs.
      if (provider == null && this.hostRegistered(account)) {
        waiting.add(account)
        continue
      }
      // A VM host not known now (its worker restarting) may still have the
      // VM and its address's MAC: its row keeps the lease until it answers.
      if (provider == null && row != null && this.leases(row)) continue
      const mac =
        provider instanceof NoMac && row != null
          ? this.machineRow(row)
          : undefined
      if (mac != null) {
        // Side by side, until one fails for a reason the others would meet:
        // then one a pass, each in its turn, until NoMac answers again.
        const started = this.startMac(mac, async () => {
          if (await this.sweepStray(name, stray, provider))
            this.unanswered.delete(account)
          else {
            this.unanswered.add(account)
            this.strays.delete(name)
            this.strays.set(name, stray)
          }
        })
        if (started && this.unanswered.has(account)) waiting.add(account)
      } else if (!(await this.sweepStray(name, stray, provider)))
        waiting.add(account)
    }
  }

  /** Destroys one stray; false when its account's others wait for the next pass. */
  private async sweepStray(
    name: string,
    stray: Stray,
    provider: CloudProvider | undefined,
  ): Promise<boolean> {
    const { row } = stray
    if (provider != null)
      try {
        if (stray.snapshot === true) await provider.deleteSnapshot(name)
        else await provider.destroy(name)
      } catch (error) {
        // Asked again on the next pass.
        if (accountWide(error)) return false
        // A VM host's answer about this VM alone (still being made, or
        // locked): asked again a minute later, then two, four, up to an
        // hour, behind the host's others. The host's other strays wait
        // for the next pass, so a host that answers slowly costs a pass
        // one wait.
        if (error instanceof ProviderError && error.code === 'host') {
          const wait = Math.min(60_000 * 2 ** (stray.refusals ?? 0), 3_600_000)
          stray.refusals = (stray.refusals ?? 0) + 1
          stray.after = this.now() + wait
          this.strays.delete(name)
          this.strays.set(name, stray)
          if (wait === 3_600_000)
            if (row != null) this.notDestroyed(row, (error as Error).message)
            else
              this.log(
                `${stray.snapshot === true ? 'Snapshot' : 'VM'} ${name} was not deleted: ${(error as Error).message}; asking again in an hour`,
              )
          return false
        }
        // Any other answer is final for a VM a failed create may have
        // left; a machine's row keeps it counted, and it is asked again
        // an hour later.
        if (row != null) {
          stray.after = this.now() + 3_600_000
          this.notDestroyed(row, (error as Error).message)
          return true
        }
      }
    this.strays.delete(name)
    if (row != null)
      this.destroyed(row, stray.via ?? 'destroy', undefined, 'retiring')
    return true
  }

  /** Records on a retiring machine's row why its VM is still there. */
  private notDestroyed(row: number, message: string): void {
    this.db
      .prepare(
        "UPDATE cloud_machines SET error=? WHERE id=? AND state='retiring'",
      )
      .run(message, row)
    this.log(
      `Machine ${row} was not destroyed: ${message}; asking again in an hour`,
    )
  }

  /**
   * Deletes the snapshots no pool clones again: those of a gone pool, of a
   * pool that moved to another account, once none of its machines on the
   * snapshot's account is left, those of a pool's earlier base image, and
   * those a newer one of the same pool, account and image replaced (a
   * retire whose delete failed leaves them).
   * A cloud snapshot is paid for every month, and a VM host's holds its
   * disk. An account without a provider now is asked on a later pass, as
   * is one whose failure the account's other machines meet too (a link
   * that dropped, a host away, a rate limit); any other failure is asked
   * again an hour later.
   */
  private async dropGoneSnapshots(
    mine: (account: string) => boolean = () => true,
  ): Promise<void> {
    const pools = new Map(this.pools().map((pool) => [pool.name, pool]))
    const stored = this.db
      .prepare(
        'SELECT id,pool,account,provider_id,image FROM cloud_snapshots WHERE deleted_at IS NULL',
      )
      .all() as Array<{
      id: number
      pool: string
      account: string | null
      provider_id: string
      image: string | null
    }>
    // The one a pool's next machine on an account would clone: its newest.
    const newest = new Map<string, number>()
    for (const snapshot of stored) {
      const key = `${snapshot.pool} ${snapshot.account ?? ''} ${snapshot.image ?? ''}`
      newest.set(key, Math.max(newest.get(key) ?? 0, snapshot.id))
    }
    // Why no pool clones the snapshot again, and whether the pool's
    // machines on its account would still retire into it.
    const why = (snapshot: {
      id: number
      pool: string
      account: string | null
      image: string | null
    }): { reason: string; waits: boolean } | undefined => {
      const pool = pools.get(snapshot.pool)
      if (pool == null) return { reason: 'its pool is gone', waits: true }
      if (snapshot.account != null && snapshot.account !== pool.account)
        return { reason: 'its pool moved to another account', waits: true }
      if (snapshot.image != null && snapshot.image !== pool.image)
        return {
          reason: `its pool now starts from ${pool.image}`,
          waits: false,
        }
      if (
        newest.get(
          `${snapshot.pool} ${snapshot.account ?? ''} ${snapshot.image ?? ''}`,
        ) !== snapshot.id
      )
        return { reason: 'a newer snapshot replaced it', waits: false }
      return undefined
    }
    const gone = stored.flatMap((snapshot) => {
      const gone = why(snapshot)
      return gone == null ? [] : [{ ...snapshot, ...gone }]
    })
    if (gone.length === 0) return
    const live = new Set(
      this.machines().map((row) => `${row.pool} ${this.accountOf(row) ?? ''}`),
    )
    // An account that failed for all its machines is asked once a pass.
    const waiting = new Set<string>()
    for (const snapshot of gone) {
      if (this.stopped) return
      if (
        snapshot.account == null ||
        !mine(snapshot.account) ||
        waiting.has(snapshot.account)
      )
        continue
      if (snapshot.waits && live.has(`${snapshot.pool} ${snapshot.account}`))
        continue
      if ((this.goneSnapshots.get(snapshot.id) ?? 0) > this.now()) continue
      const provider = this.providerOf(snapshot.account)
      if (provider == null) continue
      try {
        await provider.deleteSnapshot(snapshot.provider_id)
      } catch (error) {
        if (accountWide(error)) waiting.add(snapshot.account)
        else {
          this.goneSnapshots.set(snapshot.id, this.now() + 3_600_000)
          this.log(
            `The ${snapshot.pool} snapshot ${snapshot.provider_id} was not deleted: ${(error as Error).message}; asking again in an hour`,
          )
        }
        continue
      }
      this.goneSnapshots.delete(snapshot.id)
      this.db
        .prepare('UPDATE cloud_snapshots SET deleted_at=? WHERE id=?')
        .run(this.now(), snapshot.id)
      this.log(
        `Deleted the ${snapshot.pool} snapshot ${snapshot.provider_id}: ${snapshot.reason}`,
      )
    }
  }

  /**
   * Drops the snapshot a machine was made from, so the pool's next machine
   * starts from the base image.
   */
  private async dropSnapshot(
    row: MachineRow,
    provider: CloudProvider,
    why: string,
  ): Promise<void> {
    if (row.from_snapshot == null) return
    this.snapshotFailures.delete(row.from_snapshot)
    this.db
      .prepare('UPDATE cloud_snapshots SET deleted_at=? WHERE id=?')
      .run(this.now(), row.from_snapshot)
    const stored = this.db
      .prepare('SELECT provider_id FROM cloud_snapshots WHERE id=?')
      .get(row.from_snapshot) as { provider_id: string }
    await provider.deleteSnapshot(stored.provider_id).catch(() => undefined)
    this.log(
      `The ${row.pool} snapshot ${why}; the next machine starts from the base image`,
    )
  }

  /** Pairs a machine once it has an address; gives up after the boot timeout and drops a bad snapshot. */
  private async pair(row: MachineRow, provider: CloudProvider): Promise<void> {
    const discard = async (why: string, then?: () => void): Promise<void> => {
      // NoMac wipes a Mac for minutes, in which it no longer counts as
      // starting: a back-off must stand before its place is free.
      if (provider instanceof NoMac && row.provider_id != null)
        await this.drop(row, provider, why, then)
      else {
        await this.discard(row, provider, why)
        then?.()
      }
    }
    const material = this.pending.get(row.id)
    const pool = this.pool(row.pool)
    if (material == null || pool == null || row.provider_id == null) {
      await discard('Its pairing material is gone (the master restarted)')
      return
    }
    if (
      this.now() - (material.since ?? row.created_at) >
      (this.options.pairTimeoutMs ?? provider.pairTimeoutMs ?? 15 * 60_000)
    ) {
      await this.dropSnapshot(row, provider, 'did not boot or pair')
      await discard('It did not pair in time')
      return
    }
    let machine: ProviderMachine | undefined
    try {
      machine = await provider.get(row.provider_id)
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      if (error.kind === 'capacity' || error.kind === 'other') {
        // The provider gave up on the machine after accepting it (a NoMac
        // session that failed): drop it, and wait as for a refused start.
        await discard(error.message, () =>
          this.backOff(
            row.pool,
            row.id,
            refusalBackoff(error),
            `The last ${row.pool} machine failed to start: ${error.message}`,
          ),
        )
        return
      }
      if (error.kind !== 'setup') throw error
      // A snapshot whose clones fail their first boot again and again keeps
      // what breaks them: the third failure in a row drops it.
      if (row.from_snapshot != null) {
        const failures = (this.snapshotFailures.get(row.from_snapshot) ?? 0) + 1
        this.snapshotFailures.set(row.from_snapshot, failures)
        if (failures >= SNAPSHOT_SETUP_FAILURES)
          await this.dropSnapshot(
            row,
            provider,
            `failed its first boot ${failures} times in a row`,
          )
      }
      // The same setup would fail again on a new machine: wait before the next.
      await discard(error.message, () =>
        this.backOff(
          row.pool,
          row.id,
          10 * 60_000,
          `The last ${row.pool} machine failed its setup, so the next starts in 10 minutes: ${error.message}`,
        ),
      )
      return
    }
    if (machine == null) {
      await discard('The provider no longer has it')
      return
    }
    if (machine.status !== 'active' || machine.address == null) return
    const address = `${machine.address}:${machine.port ?? this.options.linkPort ?? 9310}`
    try {
      const node = await this.options.registry.addMachine(
        address,
        material.certificateHash,
        material.secret,
      )
      this.pending.delete(row.id)
      if (row.from_snapshot != null)
        this.snapshotFailures.delete(row.from_snapshot)
      // Before assign gives the node its type: once it has one, the stage
      // waiting on this pool is placed on it and stops listening.
      const took = Math.round((this.now() - row.created_at) / 1000)
      this.emit(row.pool, row.id, `paired as ${machine.name} in ${took} s`)
      // What it was made with: its pool may have been saved since. A
      // browser pool machine takes no stage: the scheduler places none on
      // a node with no slots.
      const made = this.madeWith(row, pool)
      await this.options.registry.assign(node.fingerprint, {
        name: machine.name,
        type: made.type,
        labels: made.labels,
        slots: row.browsers === 1 ? 0 : made.slots,
      })
      this.db
        .prepare(
          "UPDATE cloud_machines SET state='ready',fingerprint=?,address=?,ready_at=?,last_used=? WHERE id=?",
        )
        .run(node.fingerprint, address, this.now(), this.now(), row.id)
      this.forget(row.id)
      this.log(`${machine.name} paired as ${node.fingerprint} in ${took} s`)
      if (row.browsers === 1) this.options.paired?.(node.fingerprint)
    } catch (error) {
      // Still booting or installing; the next pass tries again.
      this.log(`${machine.name} is not paired yet: ${(error as Error).message}`)
    }
  }

  /**
   * Destroys a machine and marks it destroyed. Without a provider (a VM
   * host whose facts are not back yet), or when the destroy fails, a machine
   * with a VM stays `retiring` for the stray sweep.
   */
  private async discard(
    row: MachineRow,
    provider: CloudProvider | undefined,
    why: string,
  ): Promise<void> {
    this.pending.delete(row.id)
    let failed: string | undefined
    if (row.provider_id != null)
      if (provider == null) failed = 'its VM host reports no VMs yet'
      else
        await provider.destroy(row.provider_id).catch((error: unknown) => {
          failed = (error as Error).message
        })
    // A node a person already removed stays removed.
    if (
      row.fingerprint != null &&
      this.options.registry.get(row.fingerprint) != null
    )
      this.options.registry.remove(row.fingerprint)
    // A destroy that failed (a VM host offline, say) leaves the machine
    // `retiring`, still counted, to the stray sweep.
    const account = this.accountOf(row)
    if (failed != null && row.provider_id != null && account != null) {
      this.db
        .prepare(
          "UPDATE cloud_machines SET state='retiring',error=? WHERE id=?",
        )
        .run(`${why}; it was not destroyed: ${failed}`, row.id)
      this.strays.set(row.provider_id, { account, row: row.id })
      this.log(`Machine ${row.id} was not destroyed (${why}): ${failed}`)
      this.emit(row.pool, row.id, `not destroyed (${why}): ${failed}`)
      return
    }
    this.destroyed(row.id, 'destroy', why)
    this.log(`Destroyed machine ${row.id}: ${why}`)
    this.emit(row.pool, row.id, `destroyed: ${why}`)
  }

  /**
   * Destroys a machine with no retire, `retiring` from the start, unless one
   * is under way. Its place is free before the destroy, and before `then`, which
   * may end its stages: one may run again at once, and would find the pool
   * full until the destroy answered.
   */
  private async drop(
    row: MachineRow,
    provider: CloudProvider,
    why: string,
    then?: () => void,
  ): Promise<void> {
    if (!this.claim(row)) return
    try {
      this.db
        .prepare("UPDATE cloud_machines SET state='retiring' WHERE id=?")
        .run(row.id)
      then?.()
      await this.discard(row, provider, why)
    } finally {
      this.release(row.id)
    }
  }

  /**
   * Retires a machine: drains it, has the worker remove its identity,
   * pairing, stage directories, keychains and browser profile roots (and
   * checks none remain, logging what went),
   * powers it off, snapshots it, destroys it and deletes the pool's previous
   * snapshot. A failed snapshot still destroys the machine and keeps the
   * previous snapshot.
   */
  async retire(row: MachineRow, why: string): Promise<void> {
    if (!this.claim(row)) return
    try {
      // A master that stopped meanwhile leaves it `ready`, to retire later.
      if (!(await this.drained(row)) || this.stopped) return
      await this.retireClaimed(row, why)
    } finally {
      this.release(row.id)
    }
  }

  /** Marks a machine retiring in this master, unless it already is or cannot be. */
  private claim(row: MachineRow): boolean {
    if (
      this.providerOf(this.accountOf(row)) == null ||
      row.provider_id == null ||
      this.retiring.has(row.id)
    )
      return false
    this.retiring.add(row.id)
    this.hold(row)
    return true
  }

  /** The rest of `retire`, once the machine is claimed and drained. */
  private async retireClaimed(row: MachineRow, why: string): Promise<void> {
    const provider = this.providerOf(this.accountOf(row))
    if (provider == null || row.provider_id == null) return
    this.db
      .prepare("UPDATE cloud_machines SET state='retiring' WHERE id=?")
      .run(row.id)
    this.log(`Retiring ${row.pool} machine ${row.id}: ${why}`)
    this.emit(row.pool, row.id, `retiring: ${why}`)
    let clean = false
    const link =
      row.fingerprint == null
        ? undefined
        : this.options.registry.link(row.fingerprint)
    // A VM host's snapshot is cloned again, so the guest's machine
    // identity goes too: on the worker's own scrub, else over SSH.
    const clone = hostOf(this.accountOf(row)) != null
    if (link != null)
      try {
        const scrub = (await link.request(
          'node.scrub',
          clone ? { clone: true } : {},
          120_000,
        )) as { removed?: string[]; remaining: string[] }
        // A worker names each path it removed in full (older ones its name).
        const removed = scrub.removed ?? []
        this.log(
          `Machine ${row.id} scrub removed ${removed.length === 0 ? 'nothing' : removed.join(', ')}`,
        )
        clean = scrub.remaining.length === 0
        if (!clean)
          this.log(
            `Machine ${row.id} kept ${scrub.remaining.join(', ')}; it is not snapshotted`,
          )
        else if (
          clone &&
          scrub.removed?.includes('machine-id') !== true &&
          provider.resetIdentity != null
        )
          await provider.resetIdentity(row.provider_id)
      } catch (error) {
        clean = false
        this.log(`Machine ${row.id} did not scrub: ${(error as Error).message}`)
      }
    // A node a person already removed stays removed.
    if (
      row.fingerprint != null &&
      this.options.registry.get(row.fingerprint) != null
    )
      this.options.registry.remove(row.fingerprint)
    await provider.powerOff(row.provider_id).catch(() => undefined)
    // A provider without snapshots (NoMac) just stops the machine. One of
    // an earlier setting holds its place until it is gone (`holding`), and
    // a request may wait for it. A machine its pool would not make now (the
    // pool is gone, starts from another image or is on another account)
    // leaves nothing for a next machine.
    const pool = this.pool(row.pool)
    if (
      clean &&
      !this.holding.has(row.id) &&
      provider.supportsSnapshots !== false &&
      pool != null &&
      this.accountOf(row) === pool.account &&
      (row.image == null || row.image === pool.image)
    ) {
      this.db
        .prepare("UPDATE cloud_machines SET state='snapshotting' WHERE id=?")
        .run(row.id)
      try {
        const snapshot = await provider.snapshot(
          row.provider_id,
          `${this.tag()}-${row.pool}-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}`,
        )
        // Only this account's and image's: a pool that moved leaves its
        // old account's snapshots to the sweep, through their own
        // provider, as it does an earlier image's.
        const previous = this.db
          .prepare(
            'SELECT id,provider_id FROM cloud_snapshots WHERE pool=? AND (account IS NULL OR account=?) AND (image IS NULL OR image=?) AND deleted_at IS NULL',
          )
          .all(row.pool, this.accountOf(row) ?? null, pool.image) as Array<{
          id: number
          provider_id: string
        }>
        this.db
          .prepare(
            'INSERT INTO cloud_snapshots(pool,account,provider_id,source_machine,size_gb,version,image,created_at) VALUES(?,?,?,?,?,?,?,?)',
          )
          .run(
            row.pool,
            this.accountOf(row) ?? null,
            snapshot.id,
            row.id,
            snapshot.sizeGb,
            this.options.github?.()?.version ?? '',
            row.image,
            this.now(),
          )
        // One not deleted now stays live, and the sweep deletes it:
        // a newer one replaced it.
        for (const old of previous) {
          try {
            await provider.deleteSnapshot(old.provider_id)
          } catch (error) {
            this.log(
              `The ${row.pool} snapshot ${old.provider_id} was not deleted: ${(error as Error).message}`,
            )
            continue
          }
          this.db
            .prepare('UPDATE cloud_snapshots SET deleted_at=? WHERE id=?')
            .run(this.now(), old.id)
        }
      } catch (error) {
        this.log(
          `Snapshot of machine ${row.id} failed; the previous snapshot stays: ${(error as Error).message}`,
        )
      }
    }
    // A destroy that fails leaves the machine `retiring`, with why, to
    // the stray sweep, which asks again while the failure is transient:
    // the pass goes on, and the machine still counts until it is gone.
    try {
      await provider.destroy(row.provider_id)
      this.destroyed(row.id, 'destroy')
      this.emit(row.pool, row.id, `destroyed: ${why}`)
    } catch (error) {
      const failed = (error as Error).message
      this.db
        .prepare(
          "UPDATE cloud_machines SET state='retiring',error=? WHERE id=?",
        )
        .run(failed, row.id)
      const account = this.accountOf(row)
      if (account != null)
        this.strays.set(row.provider_id, { account, row: row.id })
      this.log(`Machine ${row.id} was not destroyed: ${failed}`)
    }
  }

  /**
   * A browser pool machine's drain before its retire, while its row is
   * still `ready`: true when the retire goes on. A drain that withdrew
   * its browsers with no lease on it, or found no link, goes on; one whose
   * push was not applied, that a lease landed in, or whose leases could
   * not be read, puts the retire off to a later pass, unless the machine
   * is at its hard limit. Any other machine goes on at once.
   */
  private async drained(row: MachineRow): Promise<boolean> {
    const drain = this.options.drain
    if (row.browsers !== 1 || row.fingerprint == null || drain == null)
      return true
    const limit = this.atLimit(row)
    const answer = await drain(row.fingerprint).catch(
      (): DrainAnswer => 'unread',
    )
    const machine = `${row.pool} machine ${row.id}`
    if (answer === 'noLink')
      this.log(
        `Draining ${machine}: it has no link, so it has no lease to wait for`,
      )
    else if (answer === 'withdrawn')
      this.log(`Draining ${machine}: its browsers are withdrawn`)
    else {
      const held = {
        unapplied: 'its drain push was not applied',
        leased: 'a lease landed while it drained',
        unread: 'its leases could not be read',
      }[answer]
      if (limit == null) {
        this.log(
          `Retire of ${machine} ${answer === 'leased' ? 'cancelled' : 'put off'}: ${held}`,
        )
        this.passedOver.set(row.id, (this.passedOver.get(row.id) ?? 0) + 1)
        return false
      }
      this.log(
        `Retire of ${machine} goes on at its ${limit}-hour limit: ${held}`,
      )
    }
    // The drain took seconds: a machine that left `ready` meanwhile stays as it is.
    return this.machineRow(row.id)?.state === 'ready'
  }

  /** One pass: pair booting machines, track use, retire idle ones, keep the firewall and budget current. */
  tick(): Promise<void> {
    // Beside the pass, which a slow provider can hold for minutes.
    if (!this.stopped) void this.options.macLimits?.read()
    const pass = (this.ticking ??= this.pass()
      .catch((error: unknown) =>
        this.log(`Cloud pass failed: ${(error as Error).message}`),
      )
      .finally(() => {
        this.ticking = undefined
        if (!this.stopped) this.options.afterPass?.()
      }))
    // The timer's next pass does not wait for the VM hosts' lanes; a
    // caller of tick does.
    return pass.then(async () => await this.settled())
  }

  /** Once every VM host's lane the passes started is done. */
  async settled(): Promise<void> {
    while (this.lanes.size > 0) await Promise.all(this.lanes.values())
  }

  /**
   * Reads this month's spend across every source: the pools', test
   * machines' and more. A spend that cannot be read closes the budget, so
   * no machine is made on a figure that may be short, until a pass reads it.
   */
  private async measure(): Promise<void> {
    const at = this.now()
    try {
      const { spend } = this.options
      let spent: { total: number; charged: number }
      if (spend != null) spent = await spend.spent(at)
      else {
        const dollars = await this.spend(at)
        spent = { total: dollars, charged: dollars }
      }
      // Before the figures are taken up, so a standing 50% warning does not
      // go for as long as the first read after day 10 takes.
      await this.measureEarly(at)
      this.spent = { at, ...spent }
      this.spendFailure = undefined
    } catch (error) {
      const reason = budgetUnreadable((error as Error).message)
      if (reason !== this.spendFailure) this.log(reason)
      this.spendFailure = reason
    }
    this.measured = true
  }

  /**
   * Reads the spend of the month's first ten days, once they are over and
   * once a month: whether half the budget was reached in them. A read that
   * fails only leaves the 50% warning out, and the next pass tries again.
   */
  private async measureEarly(now: number): Promise<void> {
    const month = monthStart(now)
    const end = earlyEnd(now)
    if (now < end || this.early?.month === month) return
    try {
      const { spend } = this.options
      const dollars =
        spend == null
          ? await this.spendBetween(month, end)
          : await spend.until(end)
      this.early = { month, dollars }
      this.earlyFailure = undefined
    } catch (error) {
      const reason = `Whether half the cloud budget was spent by day 10 cannot be told: ${(error as Error).message}`
      if (reason !== this.earlyFailure) this.log(reason)
      this.earlyFailure = reason
    }
  }

  private async pass(): Promise<void> {
    if (this.stopped) return
    this.pruneProbes()
    this.pickGivingWay()
    // A VM host's work goes to its lanes (`lanes`); the pass does the
    // cloud accounts' own.
    const cloud = (account: string): boolean => hostOf(account) == null
    const retires = new Map<string, MachineRow[]>()
    const pairs = new Map<string, MachineRow[]>()
    const drains = new Map<string, Array<{ row: MachineRow; why: string }>>()
    // Before the early return: the last pool's snapshots outlive its last
    // machine, and with them every account.
    await this.dropGoneSnapshots(cloud)
    if (this.accounts().length === 0) {
      this.startLanes(retires, pairs)
      // No pool, but other spend (test machines and their snapshots, test
      // storage, Device Farm) still draws on the one budget: its warning
      // shows without a pool. Nothing spending this month is $0 spent, so an
      // earlier month's warning or failure goes.
      if (this.options.spend?.spends() === true) await this.measure()
      else {
        this.spent = undefined
        this.spendFailure = undefined
        this.measured = true
      }
      return
    }
    // Before the spend, which is priced from the same answer.
    await this.readPrices()
    await this.measure()
    await this.sweepStrays(cloud)
    await this.dropStopped(cloud)
    // Only a read spend past the budget retires machines; one that cannot be
    // read stops new machines (demand) and leaves the running ones alone.
    const overBudget = this.spendFailure == null && this.budgetReason() != null
    for (const account of new Set(this.pools().map((pool) => pool.account))) {
      if (hostOf(account) != null) continue
      const provider = this.providerOf(account)
      if (provider != null) await this.firewall(account, provider)
    }
    // Before the loop, which waits for each build machine it retires.
    this.startRoom(cloud)
    for (const row of this.machines()) {
      if (this.stopped) return
      if (row.state === 'creating') continue
      const provider = this.providerOf(this.accountOf(row))
      if (provider == null) continue
      if (row.state === 'pairing') {
        const account = this.accountOf(row)
        // A VM host's machine pairs in that host's pairing lane, so a host
        // whose calls hang holds up neither the pass nor another host.
        if (account != null && !cloud(account)) {
          if (!this.lanes.has(pairLane(account)))
            pairs.set(account, [...(pairs.get(account) ?? []), row])
          continue
        }
        if (provider instanceof NoMac)
          this.startMac(row, async (now) => await this.pair(now, provider))
        else await this.pair(row, provider)
        continue
      }
      if (row.state !== 'ready' || row.fingerprint == null) continue
      const account = this.accountOf(row)
      // It is in its own lane, or was until now.
      if (account != null && cloud(account) && this.givingWay.has(row.id))
        continue
      const why = this.retireWhy(row, row.fingerprint, overBudget)
      if (why == null) continue
      // A VM host's machine retires in its lane, once the lane is free.
      if (account != null && !cloud(account)) {
        if (!this.lanes.has(account))
          retires.set(account, [...(retires.get(account) ?? []), row])
        continue
      }
      if (provider instanceof NoMac) {
        this.startMac(row, async (now) => await this.retire(now, why))
        continue
      }
      // A browser pool machine's drain waits seconds on its engine, so
      // it retires off the pass, in its account's drain lane.
      if (account != null && this.drainsFirst(row)) {
        if (!this.lanes.has(drainLane(account)))
          drains.set(account, [...(drains.get(account) ?? []), { row, why }])
        continue
      }
      await this.retire(row, why)
    }
    this.startLanes(retires, pairs)
    this.startDrains(drains)
  }

  /**
   * Drops an account's ready machines whose VM has stopped or gone: one with
   * no link for two minutes is looked for at its provider, once a minute, and
   * two answers in a row that say so end its stages and destroy it, with no
   * snapshot. Nothing else would: a stage waits for its worker, and keeps
   * the machine busy. One that runs, or whose provider does not answer, is
   * left alone. A linked machine costs no read, and an account's unlinked
   * ones share one (`stoppedOf`).
   */
  private async dropStopped(mine: (account: string) => boolean): Promise<void> {
    const due = new Map<string, MachineRow[]>()
    const now = this.now()
    for (const row of this.machines()) {
      const account = this.accountOf(row)
      if (account == null || !mine(account)) continue
      if (
        row.state !== 'ready' ||
        row.fingerprint == null ||
        row.provider_id == null ||
        this.options.registry.link(row.fingerprint) != null
      ) {
        this.unlinked.delete(row.id)
        continue
      }
      const seen = this.unlinked.get(row.id) ?? { since: now }
      this.unlinked.set(row.id, seen)
      if (
        now - seen.since < UNLINKED_MS ||
        (seen.asked != null && now - seen.asked < STOPPED_ASK_MS)
      )
        continue
      if (this.providerOf(account) == null) continue
      seen.asked = now
      due.set(account, [...(due.get(account) ?? []), row])
    }
    for (const [account, rows] of due) {
      const provider = this.providerOf(account)
      if (this.stopped) return
      if (provider == null) continue
      const stopped = await this.stoppedOf(rows, provider)
      for (const row of rows) {
        if (this.stopped) return
        const seen = this.unlinked.get(row.id)
        if (seen == null) continue
        const before = seen.stopped === true
        seen.stopped = stopped.has(row.id)
        if (!seen.stopped || !before) continue
        // The read took time: the machine may have linked or begun to retire.
        if (
          this.options.registry.link(row.fingerprint!) != null ||
          this.machineRow(row.id)?.state !== 'ready'
        )
          continue
        // One of an earlier setting holds its place until it is destroyed
        // (`holding`).
        const drop = async (): Promise<void> =>
          await this.drop(row, provider, 'Its machine stopped', () =>
            this.options.workerGone?.(row.fingerprint!, 'Its machine stopped'),
          )
        if (provider instanceof NoMac) this.startMac(row, drop)
        else await drop()
      }
    }
  }

  /**
   * Which of an account's machines have stopped or gone, from one listing of
   * its machines. One the listing lacks is asked for itself before it counts
   * as gone (NoMac lists none), and a machine the provider failed (a NoMac
   * session) is as gone. A failure the others would meet too ends the asking.
   */
  private async stoppedOf(
    rows: MachineRow[],
    provider: CloudProvider,
  ): Promise<Set<number>> {
    const stopped = new Set<number>()
    let listed: Map<string, ProviderMachine['status']>
    try {
      listed = new Map(
        (await provider.list(this.tag())).map(({ id, status }) => [id, status]),
      )
    } catch {
      return stopped
    }
    for (const row of rows)
      if (listed.get(row.provider_id!) === 'off') stopped.add(row.id)
    for (const row of rows) {
      if (this.stopped) return stopped
      if (listed.has(row.provider_id!)) continue
      try {
        const machine = await provider.get(row.provider_id!)
        if (machine == null || machine.status === 'off') stopped.add(row.id)
      } catch (error) {
        if (accountWide(error)) return stopped
        if (failedMachine(error)) stopped.add(row.id)
      }
    }
    return stopped
  }

  /** Whether a machine's retire starts with a drain (`drained`). */
  private drainsFirst(row: MachineRow): boolean {
    return (
      row.browsers === 1 &&
      row.fingerprint != null &&
      this.options.drain != null
    )
  }

  /**
   * Starts a drain lane for each cloud account with browser pool machines
   * to retire and none running. Their drains run together, so N machines
   * wait out the engine's config cache once, not N times; then the drained
   * ones retire one at a time, as the pass retires its own, so one pool's
   * snapshots do not race.
   */
  private startDrains(
    drains: Map<string, Array<{ row: MachineRow; why: string }>>,
  ): void {
    if (this.stopped) return
    for (const [account, chosen] of drains) {
      const key = drainLane(account)
      if (this.lanes.has(key)) continue
      const lane = (async (): Promise<void> => {
        const claimed = chosen.filter(({ row }) => this.claim(row))
        // Each is released at its own end: a later pass may claim it again,
        // and its place is free while the others still go.
        const held = new Set(claimed.map(({ row }) => row.id))
        const done = (id: number): void => {
          held.delete(id)
          this.release(id)
        }
        try {
          const goes = await Promise.all(
            claimed.map(async ({ row }) => {
              const goes = await this.drained(row)
              if (!goes) done(row.id)
              return goes
            }),
          )
          for (const [index, { row, why }] of claimed.entries()) {
            if (this.stopped) return
            if (goes[index] !== true) continue
            await this.retireClaimed(row, why)
            done(row.id)
          }
        } finally {
          for (const id of held) this.release(id)
        }
      })()
        .catch((error: unknown) =>
          this.log(
            `Retiring account ${account}'s browser machines failed: ${(error as Error).message}`,
          ),
        )
        .finally(() => this.lanes.delete(key))
      this.lanes.set(key, lane)
    }
  }

  /**
   * Pairs, retires or stops a NoMac Mac in a lane of its own, unless it is in one:
   * its setup answers after up to 50 s and its stop is confirmed after
   * minutes, so an account's Macs hold up neither the pass nor each other.
   * They share no snapshot to race for. The row is read again, as an
   * earlier lane may have moved it since the pass read it. Answers whether
   * the work began.
   */
  private startMac(
    row: MachineRow,
    work: (row: MachineRow) => Promise<void>,
  ): boolean {
    const key = macLane(row.id)
    const now = this.machineRow(row.id)
    if (this.stopped || this.lanes.has(key) || now?.state !== row.state)
      return false
    const lane = work(now)
      .catch((error: unknown) =>
        this.log(
          `NoMac machine ${row.id}'s work failed: ${(error as Error).message}`,
        ),
      )
      .finally(() => this.lanes.delete(key))
    this.lanes.set(key, lane)
    return true
  }

  /**
   * Retires each cloud machine picked to make room in a lane of its own:
   * what waits for one waits for no other machine's retire. A VM host's go
   * in the host's lane, as its other retires do.
   */
  private startRoom(cloud: (account: string) => boolean): void {
    if (this.stopped) return
    for (const id of this.givingWay.keys()) {
      const row = this.machineRow(id)
      const account = row == null ? undefined : this.accountOf(row)
      const key = roomLane(id)
      if (account == null || !cloud(account) || this.lanes.has(key)) continue
      const lane = this.retireIfDue(id)
        .catch((error: unknown) =>
          this.log(
            `Retiring machine ${id} to make room failed: ${(error as Error).message}`,
          ),
        )
        .finally(() => this.lanes.delete(key))
      this.lanes.set(key, lane)
    }
  }

  /** Why an idle ready machine retires now, if it does. */
  private retireReason(
    row: MachineRow,
    overBudget: boolean,
  ): string | undefined {
    const pool = this.pool(row.pool)
    if (pool == null) return 'Its pool is gone'
    // Its own account: its pool may have moved to a VM host since.
    if (overBudget && hostOf(this.accountOf(row)) == null)
      return 'The monthly budget is spent'
    // A stage that needs the master's release gets a machine that has it.
    const outdated = this.outdated(row)
    if (outdated?.replaceable === true) return outdated.reason
    // A save since its pick may have made it current again.
    if (this.givingWay.has(row.id) && this.earlier(row, pool))
      return 'Makes room for a machine of its pool’s new setting'
    const idle = this.now() - (row.last_used ?? row.ready_at ?? row.created_at)
    if (idle >= pool.ttlMinutes * 60_000)
      return `Idle for ${pool.ttlMinutes} minutes`
    // A browser pool machine's life may end before this (NoMac's session).
    const limit = this.atLimit(row)
    if (limit != null) return `Up for ${limit} hours`
    const age = this.now() - (row.ready_at ?? row.created_at)
    // A browser machine's end and a NoMac session's length were set when it
    // was made; any other idle build machine goes by its pool's hours now.
    const made = this.madeWith(row, pool)
    const hours =
      row.browsers === 1 || made.provider === 'nomac'
        ? made.hours
        : pool.maxHoursPerNode
    if (age >= hours * 3_600_000) return `Up for ${hours} hours`
    return undefined
  }

  /**
   * Starts a lane for each VM host with work and none running: its
   * reconcile, its gone snapshots, its strays, then the retires the pass
   * chose, in that order, as the pass ran them before. A host's pairing
   * machines get a lane of their own, so a long retire does not hold up a
   * new machine's pairing.
   */
  private startLanes(
    retires: Map<string, MachineRow[]>,
    pairs: Map<string, MachineRow[]>,
  ): void {
    if (this.stopped) return
    const accounts = new Set<string>([
      ...this.unreconciled,
      ...[...this.strays.values()].map((stray) => stray.account),
      ...this.pools().map((pool) => pool.account),
      // A removed pool's machine a stage keeps busy may be the host's last.
      ...this.machines().flatMap((row) => this.accountOf(row) ?? []),
      ...(
        this.db
          .prepare(
            'SELECT DISTINCT account FROM cloud_snapshots WHERE deleted_at IS NULL AND account IS NOT NULL',
          )
          .all() as Array<{ account: string }>
      ).map((row) => row.account),
      ...retires.keys(),
    ])
    for (const account of accounts) {
      if (hostOf(account) == null || this.lanes.has(account)) continue
      const mine = (other: string): boolean => other === account
      const lane = (async (): Promise<void> => {
        await this.reconcileHost(account)
        await this.dropGoneSnapshots(mine)
        await this.sweepStrays(mine)
        await this.dropStopped(mine)
        for (const chosen of retires.get(account) ?? []) {
          if (this.stopped) return
          await this.retireIfDue(chosen.id)
        }
      })()
        .catch((error: unknown) =>
          this.log(
            `VM host ${hostOf(account)}'s pool work failed: ${(error as Error).message}`,
          ),
        )
        .finally(() => this.lanes.delete(account))
      this.lanes.set(account, lane)
    }
    for (const [account, rows] of pairs) {
      const key = pairLane(account)
      if (this.lanes.has(key)) continue
      const lane = (async (): Promise<void> => {
        for (const chosen of rows) {
          if (this.stopped) return
          // Read again: an earlier pair in this lane may have discarded it.
          const row = this.machineRow(chosen.id)
          if (row?.state !== 'pairing') continue
          const provider = this.providerOf(account)
          if (provider == null) return
          await this.pair(row, provider)
        }
      })()
        .catch((error: unknown) =>
          this.log(
            `VM host ${hostOf(account)}'s pairing failed: ${(error as Error).message}`,
          ),
        )
        .finally(() => this.lanes.delete(key))
      this.lanes.set(key, lane)
    }
  }

  /**
   * Retires a machine the pass chose, if it still should go: its lane may
   * reach it minutes later, after a VM host's other retires or the rest of
   * the pass, and a stage may have taken it meanwhile.
   */
  private async retireIfDue(id: number): Promise<void> {
    const row = this.machineRow(id)
    if (row?.state !== 'ready' || row.fingerprint == null) return
    // The budget retires no VM host's machine (`retireReason`), and the
    // pass itself retires a cloud account's build machine for it.
    const why = this.retireWhy(row, row.fingerprint, false)
    if (why != null) await this.retire(row, why)
  }

  /**
   * Why a ready machine retires now, if it does. A busy one is used now,
   * so its idle time starts again, and it stays, unless it is a browser
   * pool machine at its hard limit, whose leases were capped to end by
   * then. An outdated machine retires only once idle.
   */
  private retireWhy(
    row: MachineRow,
    fingerprint: string,
    overBudget: boolean,
  ): string | undefined {
    if (!this.options.busy(fingerprint))
      return this.retireReason(row, overBudget)
    this.db
      .prepare('UPDATE cloud_machines SET last_used=? WHERE id=?')
      .run(this.now(), row.id)
    const limit = this.atLimit(row)
    return limit == null ? undefined : `Up for ${limit} hours`
  }

  /**
   * The link port admits only the master's current public address; the
   * mesh port admits everyone, so a node that cannot be dialed can dial
   * the pool's machines (it answers nothing without a cluster certificate).
   */
  private async firewall(
    account: string,
    provider: CloudProvider,
  ): Promise<void> {
    if (this.options.publicAddress == null) return
    const address = await this.options.publicAddress().catch(() => undefined)
    if (address == null || address === this.firewallFor.get(account)) return
    await provider.firewall(
      `mason-pools-${this.options.masterId}`,
      [
        { port: this.options.linkPort ?? 9310, sources: [address] },
        { port: this.options.meshPort ?? 9330, sources: ['0.0.0.0/0', '::/0'] },
      ],
      this.tag(),
    )
    this.firewallFor.set(account, address)
    this.log(
      `Cloud firewall of account ${account} admits the link port from ${address} and the mesh port from anywhere`,
    )
  }

  /**
   * On startup: destroys tagged machines and deletes snapshots the master has
   * no record of, and drops machines that were booting when it stopped (their
   * pairing material was never stored).
   */
  async reconcile(): Promise<{ machines: number; snapshots: number }> {
    let machines = 0
    let snapshots = 0
    for (const account of this.accounts()) {
      const provider = this.providerOf(account)
      if (provider == null) {
        // A VM host whose facts are not back yet is reconciled once they are.
        if (this.hostRegistered(account))
          machines += await this.reconcileLater(account, undefined)
        continue
      }
      try {
        const found = await this.reconcileAccount(account, provider)
        machines += found.machines
        snapshots += found.snapshots
      } catch (error) {
        const message = (error as Error).message
        // One account's failure holds up no other's.
        if (hostOf(account) == null) {
          this.log(`Cloud account ${account} was not reconciled: ${message}`)
          continue
        }
        this.log(`VM host ${hostOf(account)} was not reconciled: ${message}`)
        machines += await this.reconcileLater(account, provider)
      }
    }
    return { machines, snapshots }
  }

  /** Whether a VM host's node is still registered: a provider it lacks now comes back with its facts. */
  private hostRegistered(account: string): boolean {
    const host = hostOf(account)
    return host != null && this.options.registry.get(host) != null
  }

  /**
   * Leaves a VM host to a later pass. What it was making when the master
   * stopped is dropped now (`restarted`): that create's link is gone, and
   * its row would hold its pool waiting for it. A machine with a VM, or a
   * create that leased a public address, stays `retiring` for the stray
   * sweep.
   */
  private async reconcileLater(
    account: string,
    provider: CloudProvider | undefined,
  ): Promise<number> {
    this.unreconciled.add(account)
    let dropped = 0
    for (const row of this.machines())
      if (
        this.accountOf(row) === account &&
        (row.state === 'creating' || row.state === 'pairing')
      ) {
        await this.restarted(row, account, provider)
        dropped++
      }
    return dropped
  }

  /**
   * Drops a machine the master was making or pairing when it stopped. A VM
   * host's create with a public address and no answer yet may still be
   * making the VM with the address's MAC: it goes to the stray sweep by
   * its VM's name, keeping the address until the VM is destroyed. A NoMac
   * Mac is stopped in its own lane (`startMac`), which the passes do not
   * wait for.
   */
  private async restarted(
    row: MachineRow,
    account: string,
    provider: CloudProvider | undefined,
  ): Promise<void> {
    const why = 'The master restarted while it booted'
    if (
      row.state === 'creating' &&
      row.provider_id == null &&
      hostOf(account) != null &&
      this.leases(row.id)
    ) {
      this.pending.delete(row.id)
      this.sweepMade(
        row.id,
        poolVmName(this.options.masterId, row.pool, row.id),
        account,
        why,
      )
      this.log(`Machine ${row.id} goes once its VM is destroyed: ${why}`)
      return
    }
    if (provider instanceof NoMac && row.provider_id != null) {
      this.startMac(row, async (now) => await this.drop(now, provider, why))
      return
    }
    await this.discard(row, provider, why)
  }

  /**
   * Reconciles a VM host that did not answer at start, once it is linked.
   * One whose link drops or times out is asked again on the next pass; one
   * that answers with a failure of its own, a minute later, then two, four,
   * up to an hour, with why in the log.
   */
  private async reconcileHost(account: string): Promise<void> {
    if (!this.unreconciled.has(account)) return
    const provider = this.providerOf(account)
    const host = hostOf(account)!
    if (provider == null) {
      // Its facts are not back yet; a node that is gone is done with.
      if (!this.hostRegistered(account)) this.unreconciled.delete(account)
      return
    }
    if (this.options.registry.link(host) == null) return
    const waits = this.reconcileWaits.get(account)
    if (waits != null && waits.after > this.now()) return
    try {
      const found = await this.reconcileAccount(account, provider)
      this.unreconciled.delete(account)
      this.reconcileWaits.delete(account)
      this.log(
        `VM host ${host} was reconciled: ${found.machines} machines and ${found.snapshots} snapshots it has no record of go`,
      )
    } catch (error) {
      if (accountWide(error)) return
      const failures = (waits?.failures ?? 0) + 1
      const wait = Math.min(60_000 * 2 ** (failures - 1), 3_600_000)
      this.reconcileWaits.set(account, { after: this.now() + wait, failures })
      this.log(
        `VM host ${host} was not reconciled: ${(error as Error).message}; asking again in ${wait / 60_000} minutes`,
      )
    }
  }

  private async reconcileAccount(
    account: string,
    provider: CloudProvider,
  ): Promise<{ machines: number; snapshots: number }> {
    let machines = 0
    let snapshots = 0
    const rows = this.machines().filter(
      (row) => this.accountOf(row) === account,
    )
    const known = new Map(rows.map((row) => [row.provider_id, row]))
    // A VM host's go to the stray sweep, in its lane, with its backoff for
    // a VM the host will not delete yet.
    const host = hostOf(account) != null
    for (const machine of await provider.list(this.tag())) {
      if (known.get(machine.id) == null) {
        machines++
        if (host) {
          if (!this.strays.has(machine.id))
            this.strays.set(machine.id, { account })
          this.log(`Destroying ${machine.name}: the master has no record of it`)
          continue
        }
        await provider.destroy(machine.id)
        this.log(`Destroyed ${machine.name}: the master has no record of it`)
      }
    }
    for (const row of rows)
      if (row.state === 'creating' || row.state === 'pairing') {
        await this.restarted(row, account, provider)
        machines++
      } else if (
        row.provider_id != null &&
        (await provider.get(row.provider_id).catch((error: unknown) => {
          if (failedMachine(error)) return undefined
          throw error
        })) == null
      ) {
        if (row.fingerprint != null)
          this.options.workerGone?.(row.fingerprint, 'Its machine is gone')
        this.destroyed(row.id, 'reconcile')
      }
    const recorded = new Set(
      (
        this.db
          .prepare(
            'SELECT provider_id FROM cloud_snapshots WHERE deleted_at IS NULL',
          )
          .all() as Array<{ provider_id: string }>
      ).map((row) => row.provider_id),
    )
    for (const snapshot of await provider.snapshots())
      if (
        snapshot.name.startsWith(`${this.tag()}-`) &&
        !recorded.has(snapshot.id)
      ) {
        snapshots++
        if (host) {
          if (!this.strays.has(snapshot.id))
            this.strays.set(snapshot.id, { account, snapshot: true })
          this.log(
            `Deleting snapshot ${snapshot.name}: the master has no record of it`,
          )
          continue
        }
        await provider.deleteSnapshot(snapshot.id)
        this.log(
          `Deleted snapshot ${snapshot.name}: the master has no record of it`,
        )
      }
    return { machines, snapshots }
  }

  /**
   * Every pool with its live machines, as `GET /api/v2/cloud/pools`
   * answers them: the machines read once, the open pool leases once and
   * the probe records once, whatever the number of pools and machines.
   * `address` stays the link address (`vm:<name>` on a VM host);
   * `publicAddress` is the public address a machine holds. A browser pool
   * carries its probe record while it is of the pool's image and size.
   * `priceHourly` is absent until a paid pool's price is read, and
   * `testMachines` counts the live test machines made in it.
   */
  listing(): Array<
    PoolSetting & {
      priceHourly?: number
      browserProbe?: PoolBrowserProbe
      testMachines: number
      machines: PoolMachineAnswer[]
    }
  > {
    const leases =
      this.options.hostAddresses?.()?.openPool() ?? new Map<string, string>()
    const machines = this.machines()
    const count = this.room.count()
    const probes = new Map(
      (
        this.db
          .prepare('SELECT * FROM pool_browser_probes')
          .all() as unknown as ProbeRow[]
      ).map((row) => [row.pool, row]),
    )
    return this.pools().map((pool) => {
      const browserProbe = isBrowserPool(pool)
        ? probeRecord(pool, probes.get(pool.name))
        : undefined
      const priceHourly = this.priceOf(pool)
      return {
        ...pool,
        ...testerSettings(pool),
        ...(priceHourly == null ? {} : { priceHourly }),
        ...(browserProbe == null ? {} : { browserProbe }),
        testMachines: count(pool.name).tests,
        machines: machines
          .filter((machine) => machine.pool === pool.name)
          .map((machine): PoolMachineAnswer => {
            const publicAddress = leases.get(String(machine.id))
            const browsers =
              machine.state === 'ready' &&
              machine.browsers === 1 &&
              machine.fingerprint != null
                ? this.options.browsers?.(machine.fingerprint)
                : undefined
            return {
              id: machine.id,
              state: machine.state,
              madeFor: machine.browsers === 1 ? 'browsers' : 'builds',
              address: machine.address,
              ...(machine.provider_id == null
                ? {}
                : { name: machine.provider_id }),
              ...(machine.fingerprint == null
                ? {}
                : { fingerprint: machine.fingerprint }),
              created: machine.created_at,
              ...(publicAddress == null ? {} : { publicAddress }),
              ...(browsers == null ? {} : { browsers }),
            }
          }),
      }
    })
  }

  /** Machines and snapshots, for the API and `mason status`. */
  view(): { machines: MachineRow[]; snapshots: unknown[] } {
    return {
      machines: this.machines(),
      snapshots: this.db
        .prepare(
          'SELECT * FROM cloud_snapshots WHERE deleted_at IS NULL ORDER BY id',
        )
        .all(),
    }
  }
}
