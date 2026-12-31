import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Duplex } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import type { Client as SshClient } from 'ssh2'
import { POOLS_FULL } from '../../shared/api/testMachines.js'
import type { TopologyVm } from '../../shared/api/topology.js'
import type {
  TestMachine,
  TestMachineCapabilities,
  TestMachineCpuClass,
  TestMachineLogs,
  TestMachineProviderFailure,
  TestMachineRestore,
  TestMachineState,
} from '../../shared/api/testMachines.js'
import {
  NoFreeAddress,
  type HostAddresses,
  type LeaseHolder,
} from '../addresses/hostAddresses.js'
import { PAIR_LABEL } from '../addresses/settings.js'
import { Conflict, NotFound } from '../api.js'
import {
  isPendingEvent,
  isAssignLate,
  isTransient,
  isUnassignLate,
  type MachineSpec,
  type ProviderError,
} from '../cloud/digitalocean.js'
import {
  hostOf,
  parseLocalSize,
  poolVmName,
  testVmName,
} from '../cloud/vmhost.js'
import type { PoolRoom } from '../cloud/poolRoom.js'
import type { MasterDatabase } from '../database.js'
import { pause } from '../pause.js'
import { can } from '../permissions.js'
import type { Actor } from '../roles.js'
import {
  asLabels,
  bootstrapScript,
  machineTags,
  macosBootstrapScript,
} from './bootstrap.js'
import {
  cpuClassFrom,
  noneAnswered,
  NoPlatform,
  PoolsFull,
  regionOf,
  resolve,
  type OfferFilter,
  type PlatformRequest,
  type PoolLimit,
  type Resolved,
} from './catalog.js'
import {
  CAPABILITIES,
  NO_TESTER_POOL,
  providerLabel,
  type GatheredOffers,
  type MachineProvider,
  type MachineProviders,
  type PlatformOffer,
} from './providers.js'
import {
  DEFAULT_MAX_READY_TIMEOUT_SECONDS,
  DEFAULT_MAX_REPLACE_ATTEMPTS,
  DEFAULT_MAX_TTL_MINUTES,
  DEFAULT_READY_TIMEOUT_SECONDS,
  DEFAULT_REPLACE_ATTEMPTS,
  type TestMachinesSetting,
} from './settings.js'
import type { ReapSource } from './reaper.js'
import {
  BudgetRefusal,
  hoursWithin,
  type CloudSpend,
  type ChargedRow,
  type SpendSource,
} from './spend.js'
import { parseRange } from './versions.js'
import {
  OnwardError,
  sshKeyPair,
  type MachineReach,
  type OnwardConnections,
  type OnwardTarget,
} from '../relay/onward.js'

/** The most an init script may be: 1 MiB of UTF-8. */
export const INIT_SCRIPT_BYTES = 1_048_576
/** The most of one machine's init output kept: 4 MiB. */
export const OUTPUT_BYTES = 4 * 1_048_576
/** What replaces the output past the cap. */
export const OUTPUT_CUT =
  '\n[mason] The init output passed 4 MiB; the rest is dropped.\n'

/** How long init output waits to be written, so that one commit holds all that came meanwhile. */
export const OUTPUT_FLUSH_MS = 250

/** How long init output waits after a write that failed: each try may then be a commit a machine. */
export const OUTPUT_RETRY_MS = 2000

/** SQLite's answer that another connection holds the database: SQLITE_BUSY or SQLITE_LOCKED. */
const isLocked = (error: Error): boolean => {
  const { errcode } = error as { errcode?: unknown }
  return typeof errcode === 'number' && [5, 6].includes(errcode & 0xff)
}

/** A request the route answers with its own status: 413, 422, 502 or 503. */
export class MachineRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly failed?: TestMachineProviderFailure[],
    /** `pools-full` on the 503: nothing was made, and the same request may be sent again. */
    readonly code?: typeof POOLS_FULL,
  ) {
    super(message)
  }
}

/** The chosen pool's last place, or its host's, went to another machine: the create looks again without it. */
class PoolTaken extends Error {
  constructor(
    readonly pool: string,
    readonly limit: PoolLimit,
  ) {
    super(`The ${pool} pool is full`)
  }
}

/** The chosen pool stopped serving test machines: the create starts over. */
class PoolGone extends Error {}

/**
 * Picks the cheapest of the offers already read whose pool is not in
 * `full`; a `MachineRefusal` when none fits or every one is full.
 */
export type Choose = (full: ReadonlyMap<string, PoolLimit>) => Resolved

/** A request resolved over the offers read for it, its refusals as the route answers them. */
export function chooser(
  request: PlatformRequest,
  gathered: Omit<GatheredOffers, 'asked'>,
  regions: string[],
  accept: OfferFilter | undefined,
): Choose {
  return (full) => {
    try {
      return resolve(request, gathered, regions, accept, full)
    } catch (error) {
      if (error instanceof NoPlatform)
        throw new MachineRefusal(422, error.message, gathered.failed)
      if (error instanceof PoolsFull)
        throw new MachineRefusal(
          503,
          error.message,
          gathered.failed,
          POOLS_FULL,
        )
      throw error
    }
  }
}

/**
 * Why an outbound machine's agent could not dial `origin`, or nothing when
 * it can: the agent takes only an https origin, and a wildcard listen
 * address names no host a machine can reach.
 */
export function undialable(origin: string): string | undefined {
  if (origin === '') return 'the master knows no origin for it'
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return `${origin} is not an origin`
  }
  if (url.protocol !== 'https:') return `${origin} is not an https origin`
  if (['', '0.0.0.0', '[::]'].includes(url.hostname))
    return `${origin} names no host a machine can reach`
  return undefined
}

/** One `test_machines` row. */
export interface MachineRow {
  id: string
  owner: string
  creator_account: number | null
  project: string | null
  purpose: string
  labels: string
  request: string
  os: string
  version: string
  arch: string
  provider: string
  account: string | null
  region: string
  size: string
  cores: number
  memory_gb: number
  disk_gb: number
  price_hourly: number
  capabilities: string
  reach: 'inbound' | 'outbound'
  provider_id: string | null
  address: string | null
  port: number | null
  host_key: string
  machine_key: string
  reach_token_hash: string | null
  state: TestMachineState
  reason: string | null
  init_script: string | null
  init_sha256: string | null
  init_exit: number | null
  /** The snapshot (`ts-…`) the machine was made from, if any. */
  from_snapshot: string | null
  /** The pool it was made in, whose maximum it counts toward; null for one made before pools made them. */
  pool: string | null
  /** Which droplet of the machine this is: 1, one more each replacement. */
  attempt: number
  /** The holder session (`hs_…`) it was made under, if any. */
  holder: string | null
  created_at: number
  ready_at: number | null
  expires_at: number
  destroyed_at: number | null
}

/** The columns `view` reads: never the init script, up to 1 MiB, or a key. */
const VIEW_COLUMNS = [
  'id',
  'owner',
  'purpose',
  'labels',
  'os',
  'version',
  'arch',
  'provider',
  'account',
  'region',
  'size',
  'cores',
  'memory_gb',
  'disk_gb',
  'price_hourly',
  'capabilities',
  'reach',
  'address',
  'state',
  'reason',
  'init_sha256',
  'init_exit',
  'from_snapshot',
  'pool',
  'attempt',
  'holder',
  'created_at',
  'ready_at',
  'expires_at',
  'destroyed_at',
] as const satisfies ReadonlyArray<keyof MachineRow>
export type ViewRow = Pick<MachineRow, (typeof VIEW_COLUMNS)[number]>

/** How often the orphan reap lists the providers' accounts. */
const ORPHAN_LIST_MS = 5 * 60_000

/**
 * How often the orphan reap also lists every account a row has ever
 * named, the ones no row has used for a day among them.
 */
const ORPHAN_SWEEP_MS = 60 * 60_000

/** How long one readiness check may run before it fails. */
const READY_CHECK_MS = 15_000

/**
 * How long past a machine's ready deadline the stuck reaper waits before it
 * counts the machine stuck: one 60 s address poll, a 35 s pass, a 5 s wait
 * and a 30 s reaper tick, with margin, so the replacement always comes first.
 */
const READY_GRACE_MS = 180_000

/**
 * How long the stuck reaper leaves a machine whose address pair is being
 * assigned: 5 minutes for the address and droplet to settle and 90 s for the
 * assign itself, with margin. A try that hangs past it is reaped.
 */
const ATTACH_TRY_MS = 10 * 60_000

/** The shortest provider retry hint a create retry waits; a shorter one waits the backoff. */
const MIN_HINT_MS = 1000

/** The states a machine is alive in. */
const LIVE: TestMachineState[] = [
  'creating',
  'initializing',
  'ready',
  'init-failed',
]
const isLive = (state: TestMachineState): boolean => LIVE.includes(state)
/** The states a snapshot or restore holds a machine in; it is alive, and no session is admitted. */
export const HELD: TestMachineState[] = ['snapshotting', 'restoring']
const isHeld = (state: TestMachineState): boolean => HELD.includes(state)

/** The provider's answer to a create: the machine's id there and, once known, its address. */
interface MadeMachine {
  id: string
  address?: string
  port?: number
  status: string
}

/** How `resume` ended: SSH answered, it never did, the machine left the hold, or the master stopped. */
export type ResumeOutcome = 'resumed' | 'unreachable' | 'gone' | 'stopped'

/**
 * What create uses of snapshots (`TestSnapshots`, which registers itself
 * with `useSnapshots`) to make a machine from one.
 */
export interface SnapshotUse {
  /**
   * Before the insert: 404 or 409 for a snapshot that cannot be used, a
   * platform the snapshot does not satisfy (422), then the offers of the
   * snapshot's own account and regions (409, 422 or 502), narrowed by
   * `accept`, the address pool's filter, for a request with a pair.
   * Answers the snapshot's id with the choice over them.
   */
  resolveFrom(
    key: string,
    request: MachineRequest,
    accept?: OfferFilter,
  ): Promise<{ snapshot: string; choose: Choose }>
  /**
   * In create's insert transaction: the snapshot re-read (409 when it is
   * no longer available, 404 when deleted), its expiry renewed, and the
   * `testSnapshot.use` audit row.
   */
  use(actor: Actor, snapshot: string): void
  /** A snapshot by id or name, whatever its state. */
  find(key: string): { account: string | null } | undefined
}

/** A machine's latest `test_restores` row, as its answer's `restore` reads it. */
interface LatestRestore {
  id: number
  machine: string
  snapshot: string
  state: TestMachineRestore['state']
  reason: string | null
  started_at: number
  ended_at: number | null
}
const RESTORE_COLUMNS = 'id,machine,snapshot,state,reason,started_at,ended_at'

/** A latest restore, as a machine's answer's `restore`. */
const restoreView = (restore: LatestRestore): TestMachineRestore => ({
  id: restore.id,
  snapshot: restore.snapshot,
  state: restore.state,
  ...(restore.reason == null ? {} : { reason: restore.reason }),
  startedAt: restore.started_at,
  ...(restore.ended_at == null ? {} : { endedAt: restore.ended_at }),
})

/** What a machine's answer takes from its monitor and its pool's retirement settings. */
export type MonitoredFields = Pick<
  TestMachine,
  'expiresAt' | 'monitor' | 'monitorError' | 'idleSince' | 'idleEndsAt'
>

/** What the answers take from `MachineMonitors`, which registers itself with `useMonitors`. */
export interface MonitorUse {
  /**
   * Answers the fields of each row given it, from memory and at most one
   * read of the pools for them all.
   */
  answers(): (row: ViewRow) => MonitoredFields
  /** The machine is in use, whatever its readings say: its idle time starts again. */
  touch(id: string): void
}

/** The columns that reach a machine: never its init script, which may be 1 MiB. */
const REACH_COLUMNS =
  'id,state,provider,account,reach,address,port,host_key,machine_key'
type ReachRow = Pick<
  MachineRow,
  | 'id'
  | 'state'
  | 'provider'
  | 'account'
  | 'reach'
  | 'address'
  | 'port'
  | 'host_key'
  | 'machine_key'
>

/** One command `run` runs on a machine, with what it reads on stdin. */
export interface MachineCommand {
  command: string
  input?: string
}

export interface RunOptions {
  /**
   * How it takes the onward connection. `session`, as a relay session does:
   * another host key destroys the machine. `background`: on one of its own,
   * kept between calls, where any failure to connect is only an error; the
   * machine must be `ready` or `init-failed`.
   */
  as: 'session' | 'background'
  input?: string
  /** The most stdout and stderr each may hold; past it the command is ended. */
  maxBytes?: number
  /** Drops the output as it comes: none is kept, and no amount of it ends the command. */
  discard?: boolean
  /** How long the command may run before it is killed. */
  timeoutMs: number
  /** When the wait ends, connecting included, whatever the peer does then. */
  giveUpMs: number
  signal?: AbortSignal
  /** A second command for the same connection, chosen from the first's outcome. */
  next?: (ran: RunOutcome) => MachineCommand | undefined
}

/** How a command ended. */
export interface RunOutcome {
  /** Its exit status; absent when it ended without one. */
  exit?: number
  timedOut: boolean
  /** Its output passed `maxBytes`. */
  overflowed: boolean
  stdout: string
  stderr: string
}

/** The master's own actors, as its audit rows name them. */
export const masterActor = (label: string): Actor => ({ role: 'admin', label })

/**
 * A request body, checked: what create resolves and stores. `os` and
 * `version` are absent only with `fromSnapshot`, whose platform is the
 * snapshot's.
 */
export interface MachineRequest {
  os?: string
  version?: string
  arch?: string
  lts?: boolean
  minCores?: number
  minMemoryGb?: number
  minDiskGb?: number
  ttlMinutes: number
  purpose: string
  labels: string[]
  initScript?: string
  publicIp?: boolean
  addressPair?: boolean
  snapshot?: boolean
  /** The region to make the machine in: only its offers count. */
  region?: string
  /** Only sizes of this CPU class count. */
  cpuClass?: TestMachineCpuClass
  /** The pool pair to give the machine; implies `addressPair`. */
  addressPairName?: string
  /** A free pool pair carrying this label; implies `addressPair`. */
  addressPairLabel?: string
  /** The snapshot to make the machine from: an id, or a live snapshot's name. */
  fromSnapshot?: string
  /**
   * How long each attempt may take to pass the readiness probe once
   * running; `machineRequest` always sets it, absent only in an older row.
   */
  readyTimeoutSeconds?: number
  /** How many times an unready machine is replaced under the same id; as above. */
  replaceAttempts?: number
}

/** The caps a create's ready timeout and replacements are checked against. */
export interface ReadyCaps {
  maxReadyTimeoutSeconds: number
  maxReplaceAttempts: number
}

/** The caps when the setting names none. */
export const DEFAULT_READY_CAPS: ReadyCaps = {
  maxReadyTimeoutSeconds: DEFAULT_MAX_READY_TIMEOUT_SECONDS,
  maxReplaceAttempts: DEFAULT_MAX_REPLACE_ATTEMPTS,
}

const NAME = /^[a-z][a-z0-9-]{0,39}$/
const FIELDS = [
  'platform',
  'minCores',
  'minMemoryGb',
  'minDiskGb',
  'ttlMinutes',
  'purpose',
  'labels',
  'initScript',
  'publicIp',
  'addressPair',
  'snapshot',
  'region',
  'cpuClass',
  'addressPairName',
  'addressPairLabel',
  'fromSnapshot',
  'readyTimeoutSeconds',
  'replaceAttempts',
]

/** Checks a create body; every refusal is a 400 sentence, an oversized script a 413. */
export function machineRequest(
  input: unknown,
  maxTtlMinutes: number,
  caps: ReadyCaps = DEFAULT_READY_CAPS,
): MachineRequest {
  if (input == null || typeof input !== 'object' || Array.isArray(input))
    throw new Error('A test machine request is a JSON object')
  const body = input as Record<string, unknown>
  for (const field of Object.keys(body))
    if (!FIELDS.includes(field))
      throw new Error(
        `A test machine request has no field ${field.slice(0, 40)}`,
      )
  const out: MachineRequest = { ttlMinutes: 0, purpose: '', labels: [] }
  if (body.fromSnapshot != null) {
    if (
      typeof body.fromSnapshot !== 'string' ||
      body.fromSnapshot === '' ||
      body.fromSnapshot.length > 100
    )
      throw new Error('fromSnapshot is a snapshot id or name')
    out.fromSnapshot = body.fromSnapshot
  }
  // With fromSnapshot the platform is the snapshot's; one given must match it.
  const platform = body.platform as Record<string, unknown> | undefined
  if (platform != null || out.fromSnapshot == null) {
    if (platform == null || typeof platform !== 'object')
      throw new Error('platform is {os, version?, arch?, lts?}')
    for (const field of Object.keys(platform))
      if (!['os', 'version', 'arch', 'lts'].includes(field))
        throw new Error(`platform has no field ${field.slice(0, 40)}`)
    if (typeof platform.os !== 'string' || !NAME.test(platform.os))
      throw new Error('platform.os is a platform name, as ubuntu or debian')
    const version = platform.version ?? '*'
    if (typeof version !== 'string')
      throw new Error('platform.version is a version range')
    parseRange(version)
    if (
      platform.arch != null &&
      (typeof platform.arch !== 'string' || !NAME.test(platform.arch))
    )
      throw new Error('platform.arch is an architecture, as x64')
    out.os = platform.os
    out.version = version
    if (platform.arch != null) out.arch = platform.arch as string
  }
  for (const [name, value] of [
    ['platform.lts', platform?.lts],
    ['publicIp', body.publicIp],
    ['addressPair', body.addressPair],
    ['snapshot', body.snapshot],
  ] as const) {
    if (value == null) continue
    if (typeof value !== 'boolean') throw new Error(`${name} is true or false`)
    if (name === 'platform.lts') out.lts = value
    else out[name] = value
  }
  for (const name of ['minCores', 'minMemoryGb', 'minDiskGb'] as const) {
    const value = body[name]
    if (value == null) continue
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
      throw new Error(`${name} is a positive whole number`)
    out[name] = value
  }
  const ttl = body.ttlMinutes
  if (
    typeof ttl !== 'number' ||
    !Number.isInteger(ttl) ||
    ttl < 5 ||
    ttl > maxTtlMinutes
  )
    throw new Error(
      `ttlMinutes is a whole number of minutes from 5 to ${maxTtlMinutes}`,
    )
  out.ttlMinutes = ttl
  if (
    typeof body.purpose !== 'string' ||
    body.purpose.trim() === '' ||
    body.purpose.length > 200
  )
    throw new Error('purpose is 1 to 200 characters')
  out.purpose = body.purpose
  if (body.labels != null) out.labels = asLabels(body.labels)
  if (body.initScript != null) {
    if (typeof body.initScript !== 'string')
      throw new Error('initScript is the script, as text')
    if (Buffer.byteLength(body.initScript, 'utf8') > INIT_SCRIPT_BYTES)
      throw new MachineRefusal(413, 'The init script is over 1 MiB')
    if (!body.initScript.startsWith('#!'))
      throw new Error('The init script starts with #!, as #!/bin/bash')
    out.initScript = body.initScript
  }
  if (body.region != null) out.region = regionOf(body.region)
  if (body.cpuClass != null) out.cpuClass = cpuClassFrom(body.cpuClass)
  if (body.addressPairName != null) {
    if (
      typeof body.addressPairName !== 'string' ||
      body.addressPairName === '' ||
      body.addressPairName.length > 253
    )
      throw new Error('addressPairName is the DNS name of an address pair')
    if (out.addressPair === false)
      throw new Error('addressPairName needs addressPair')
    out.addressPair = true
    out.addressPairName = body.addressPairName
  }
  if (body.addressPairLabel != null) {
    if (
      typeof body.addressPairLabel !== 'string' ||
      !PAIR_LABEL.test(body.addressPairLabel)
    )
      throw new Error(
        'addressPairLabel is an address pair label: 1 to 60 lower-case letters, digits, colons, hyphens or underscores',
      )
    if (out.addressPairName != null)
      throw new Error(
        'addressPairName and addressPairLabel cannot both be given',
      )
    if (out.addressPair === false)
      throw new Error('addressPairLabel needs addressPair')
    out.addressPair = true
    out.addressPairLabel = body.addressPairLabel
  }
  // Absent, each is its default, capped by the setting.
  const { maxReadyTimeoutSeconds, maxReplaceAttempts } = caps
  const timeout =
    body.readyTimeoutSeconds ??
    Math.min(DEFAULT_READY_TIMEOUT_SECONDS, maxReadyTimeoutSeconds)
  if (
    typeof timeout !== 'number' ||
    !Number.isInteger(timeout) ||
    timeout < 60 ||
    timeout > maxReadyTimeoutSeconds
  )
    throw new Error(
      `readyTimeoutSeconds is a whole number of seconds from 60 to ${maxReadyTimeoutSeconds}`,
    )
  out.readyTimeoutSeconds = timeout
  const replace =
    body.replaceAttempts ??
    Math.min(DEFAULT_REPLACE_ATTEMPTS, maxReplaceAttempts)
  if (
    typeof replace !== 'number' ||
    !Number.isInteger(replace) ||
    replace < 0 ||
    replace > maxReplaceAttempts
  )
    throw new Error(
      `replaceAttempts is a whole number from 0 to ${maxReplaceAttempts}`,
    )
  out.replaceAttempts = replace
  return out
}

/**
 * What test machines ask of the address pool (`AddressPairs`), when the
 * master has one: the filter a request with a pair resolves through, the
 * pair held in the machine's own transaction, its assignment once the
 * machine's address is known, the init script's environment, and the pair
 * a machine holds.
 */
export interface MachineAddresses {
  /**
   * For a request with `addressPair`: offers whose account and region have
   * a free pair (the named one's, with a name). A named pair that is
   * unknown or not free is a 422 `MachineRefusal`.
   */
  filter(request: MachineRequest): OfferFilter | undefined
  /**
   * Holds the pair for a machine being made, in its transaction (a host
   * pair's address leased with it); a 422 `MachineRefusal` when none is
   * free now.
   */
  hold(
    id: string,
    request: MachineRequest,
    provider: MachineProvider,
    offer: PlatformOffer,
    actor: Actor,
  ): void
  /**
   * Assigns a held pair once the machine's address is known (a host pair's
   * is on its VM already); throws why it could not.
   */
  attach(id: string): Promise<void>
  /**
   * Before a machine's droplet is replaced: its assigned pair is taken off
   * the old droplet and goes back to pending, for `attach` to assign to the
   * new one; throws why it could not.
   */
  detach(id: string): Promise<void>
  /** `MASON_ADDRESS_NAME` and `MASON_ADDRESS_IP` for the init script, when the machine holds a pair. */
  initEnv(id: string): Record<string, string> | undefined
  /** The pair a machine holds (pending or assigned). */
  pairOf(id: string): { name: string; ip: string } | undefined
  /** The pair each machine holds, by machine id, in one query. */
  openPairs(): Map<string, { name: string; ip: string }>
}

/** A word in single quotes, as a POSIX shell reads it. */
const quoted = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`

/** Every state but `destroyed`, as SQL: named, so the state index is used. */
const LIVE_STATES = [
  'creating',
  'initializing',
  'ready',
  'init-failed',
  'snapshotting',
  'restoring',
  'destroying',
]
  .map((state) => `'${state}'`)
  .join(',')

/** `tm-` and ten lowercase base32 characters. */
export function machineId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
  const bytes = randomBytes(10)
  return `tm-${[...bytes].map((byte) => alphabet[byte & 31]).join('')}`
}

const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex')

/** The live machines of reaped holder sessions that no snapshot or restore holds: a read of the live ones by state. */
export const END_HOLDER_MACHINES = `UPDATE test_machines SET state='destroying', reason='holder gone'
  WHERE state IN ('creating','initializing','ready','init-failed') AND holder IS NOT NULL
    AND EXISTS (SELECT 1 FROM holders WHERE id=test_machines.holder AND reaped_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM test_snapshots WHERE machine=test_machines.id AND state='creating')
  RETURNING id, holder`

export interface TestMachinesOptions {
  database: MasterDatabase
  providers: MachineProviders
  setting: () => TestMachinesSetting | undefined
  /** The room left in the pools, which builds share. */
  room?: PoolRoom
  /** The `cloud.monthlyBudget`. */
  budget: () => number
  spend: CloudSpend
  onward: OnwardConnections
  /** Names this master's machines: their `mason-tm-<id>` tag. */
  masterId: string
  log?: (line: string) => void
  /** How long between attempts to reach a machine being made: 5 s. */
  retryMs?: number
  /** How many readiness checks in a row a machine passes before it is ready: 3. */
  readyPasses?: number
  /** How long between those passes: 5 s. */
  readyGapMs?: number
  /** How long a machine may stay creating: 15 minutes. */
  stuckMs?: number
  /** How long an init script may run: 60 minutes. */
  initTimeoutMs?: number
  /** Waits; the tests' fake clock advances instead. */
  sleep?: (ms: number) => Promise<void>
  /** How long `sync` before a snapshot may run before it is killed: 60 s. */
  syncTimeoutMs?: number
  /** When `sync` stops waiting, whatever the channel does: 80 s. */
  syncGiveUpMs?: number
  /** How long `resume` waits for SSH: 15 minutes. */
  resumeMs?: number
  /** How an outbound machine's agent dials the master (the resolved offer's entry). */
  outbound?: (offer: PlatformOffer) => { origin: string; pin: string }
  /** An outbound machine's agent stream, while its link is up. */
  outboundStream?: (id: string) => Promise<Duplex>
  /** The address pool, when the master has one. */
  addresses?: () => MachineAddresses | undefined
  /** VM hosts' public addresses, which a `publicIp` machine on a VM host leases. */
  hostAddresses?: () => HostAddresses | undefined
  /** Refuses a holder session that is not live and the actor's: 410 once it has ended, else 409. */
  holderLive?: (actor: Actor, holder: string) => void
}

/** A test machine as a lease's holder. */
const testHolder = (id: string): LeaseHolder => ({ kind: 'test', id })

/**
 * Test machines: records, states, create, destroy, access, and the init
 * runner. Emits `destroying` with a machine's id when its teardown starts,
 * and `held` when a snapshot or restore holds it.
 */
export class TestMachines extends EventEmitter {
  private stopped = false
  private readonly tasks = new Set<Promise<void>>()
  private readonly destroys = new Map<string, Promise<void>>()
  /** Machines the provider is making, until its answer is recorded. */
  private readonly making = new Map<string, Promise<void>>()
  /** When the try began that is assigning a machine's address pair now. */
  private readonly attaching = new Map<string, number>()
  /**
   * When the provider's answer came, by machine still creating: the stuck
   * window runs from then, so an hour's image pull on a VM host is not
   * counted against the machine's time to answer.
   */
  private readonly madeAt = new Map<string, number>()
  /**
   * When the current attempt could first be probed, by machine still
   * creating: its ready deadline runs from then. The provider reported it
   * running (`active` with its address; an outbound machine's answer) and
   * its address pair was assigned, or a machine in `bootUnknown` first
   * answered.
   */
  private readonly readySince = new Map<string, number>()
  /**
   * The machines still creating that may be in their first boot though the
   * provider reports them running: a VM host's that a restarted master
   * resumed, whose boots under way only the master that began them knew.
   * Until one answers with the pinned host key it is the stuck window's.
   */
  private readonly bootUnknown = new Set<string>()
  /**
   * The provider ids of droplets a replacement destroyed, by machine still
   * creating: a later attempt's adoption never takes one of them.
   */
  private readonly discarded = new Map<string, Set<string>>()
  /** Why the latest attempt to reach a creating machine failed. */
  private readonly lastFailure = new Map<string, string>()
  /** Output bytes kept, by machine. */
  private readonly outputBytes = new Map<string, number>()
  /** Output not written yet, by machine, in the order it came. */
  private readonly waiting = new Map<string, string[]>()
  private flushing: NodeJS.Timeout | undefined
  /** The machines whose output could not be written at the last try; the log says so. */
  private readonly unwritten = new Set<string>()
  /**
   * Orphans the previous listing of each account found, by
   * `<account> <provider id>`, with the account.
   */
  private previousOrphans = new Map<string, string>()
  /** When the orphan reap last listed the accounts. */
  private orphansListedAt: number | undefined
  /** When the orphan reap last listed every account (its first look starts the hour). */
  private orphansSweptAt: number | undefined
  private readonly sleepers = new Set<() => void>()
  /** Each create backoff's wake, by machine: only its destroy or a stop cuts it short. */
  private readonly backoffs = new Map<string, () => void>()
  /**
   * Each readiness probe's wait, by machine: only its destroy, its own
   * agent connecting or a stop cuts it short.
   */
  private readonly probeWaits = new Map<string, () => void>()
  /**
   * Machines a create may have made unanswered (a 5xx, or a restart before
   * the answer): their teardown looks for the droplet by name.
   */
  private readonly unanswered = new Set<string>()
  private snapshots: SnapshotUse | undefined
  private monitors: MonitorUse | undefined

  constructor(private readonly options: TestMachinesOptions) {
    super()
  }

  /** Lets create make machines from snapshots. */
  useSnapshots(snapshots: SnapshotUse): void {
    this.snapshots = snapshots
  }

  /** Lets the answers show what the machines' monitors read. */
  useMonitors(monitors: MonitorUse): void {
    this.monitors = monitors
  }

  private get db(): MasterDatabase['db'] {
    return this.options.database.db
  }
  private now(): number {
    return this.options.database.now()
  }
  private log(line: string): void {
    this.options.log?.(line)
  }

  private async sleep(ms: number): Promise<void> {
    if (this.stopped) return
    if (this.options.sleep != null) {
      await this.options.sleep(ms)
      return
    }
    await new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer)
        this.sleepers.delete(wake)
        resolve()
      }
      const timer = setTimeout(wake, ms)
      this.sleepers.add(wake)
    })
  }

  /**
   * A create's backoff: a timer of its own, which `outboundConnected` and
   * other machines' destroys leave running; this machine's destroy or the
   * master's stop ends it.
   */
  private async backoff(id: string, ms: number): Promise<void> {
    if (this.stopped) return
    if (this.options.sleep != null) {
      await this.options.sleep(ms)
      return
    }
    await new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer)
        if (this.backoffs.get(id) === wake) this.backoffs.delete(id)
        resolve()
      }
      const timer = setTimeout(wake, ms)
      this.backoffs.set(id, wake)
    })
  }

  /**
   * A readiness probe's wait, between passes or after a failure: a timer
   * of its own, as a backoff's, which other machines' destroys and agents
   * leave running.
   */
  private async probeWait(id: string, ms: number): Promise<void> {
    if (this.stopped) return
    if (this.options.sleep != null) {
      await this.options.sleep(ms)
      return
    }
    await new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer)
        if (this.probeWaits.get(id) === wake) this.probeWaits.delete(id)
        resolve()
      }
      const timer = setTimeout(wake, ms)
      this.probeWaits.set(id, wake)
    })
  }

  private track(task: Promise<void>): void {
    const tracked = task.catch((error: unknown) =>
      this.log(`A test machine task failed: ${(error as Error).message}`),
    )
    this.tasks.add(tracked)
    void tracked.finally(() => this.tasks.delete(tracked))
  }

  row(id: string): MachineRow | undefined {
    return this.db.prepare('SELECT * FROM test_machines WHERE id=?').get(id) as
      | MachineRow
      | undefined
  }

  /**
   * The answer for a row: never a key, token or script. `restore` is the
   * machine's latest restore when the caller read it already (`null`: it
   * has none), as `leased` and `pair` are; otherwise each is read here.
   */
  view(
    row: ViewRow,
    restore: LatestRestore | null = this.latestRestore(row.id),
    leased: string | null = this.leasedIp(row),
    pair: { name: string; ip: string } | null = this.options
      .addresses?.()
      ?.pairOf(row.id) ?? null,
    monitored = this.monitors?.answers(),
  ): TestMachine {
    return {
      id: row.id,
      platform: { os: row.os, version: row.version, arch: row.arch },
      cores: row.cores,
      memoryGb: row.memory_gb,
      diskGb: row.disk_gb,
      priceHourly: row.price_hourly,
      region: row.region,
      size: row.size,
      cpuClass: this.options.providers.cpuClass(row.provider, row.size),
      provider: providerLabel({
        name: row.provider,
        ...(row.account == null ? {} : { account: row.account }),
      }),
      ...(row.pool == null ? {} : { pool: row.pool }),
      capabilities: JSON.parse(row.capabilities) as TestMachineCapabilities,
      // A VM host's machine (`vm:<name>`) has no address of its own, only
      // the public address it leased.
      ...(leased != null
        ? { address: leased }
        : row.reach === 'inbound' &&
            row.address != null &&
            !row.address.startsWith('vm:')
          ? { address: row.address }
          : {}),
      ...(pair == null ? {} : { addressPair: pair }),
      state: row.state,
      ...(row.reason == null ? {} : { reason: row.reason }),
      purpose: row.purpose,
      labels: JSON.parse(row.labels) as string[],
      owner: row.owner,
      createdAt: row.created_at,
      ...(row.ready_at == null ? {} : { readyAt: row.ready_at }),
      expiresAt: row.expires_at,
      ...(row.destroyed_at == null ? {} : { destroyedAt: row.destroyed_at }),
      ...(row.init_sha256 == null ? {} : { initSha256: row.init_sha256 }),
      ...(row.init_exit == null ? {} : { initExit: row.init_exit }),
      ...(restore == null ? {} : { restore: restoreView(restore) }),
      ...(row.from_snapshot == null ? {} : { fromSnapshot: row.from_snapshot }),
      ...monitored?.(row),
      // Answered once the machine was replaced, so a first attempt's answer is unchanged.
      ...(row.attempt > 1 ? { attempt: row.attempt } : {}),
      ...(row.holder == null ? {} : { holder: row.holder }),
    }
  }

  /** The public address a VM host's machine leased; null when it holds none. */
  private leasedIp(row: Pick<MachineRow, 'id' | 'account'>): string | null {
    if (hostOf(row.account) == null) return null
    return (
      this.options.hostAddresses?.()?.addressOf(testHolder(row.id))?.ip ?? null
    )
  }

  /**
   * The public address a machine is made or restored with: its open lease
   * on its VM host, with a test machine's open inbound rules.
   */
  wanOf(id: string): MachineSpec['wan'] {
    const lease = this.options.hostAddresses?.()?.addressOf(testHolder(id))
    return lease == null ? undefined : { ip: lease.ip, inbound: 'open' }
  }

  /** A machine's latest restore; null when it has none. */
  private latestRestore(id: string): LatestRestore | null {
    return (
      (this.db
        .prepare(
          `SELECT ${RESTORE_COLUMNS} FROM test_restores WHERE machine=? ORDER BY id DESC LIMIT 1`,
        )
        .get(id) as LatestRestore | undefined) ?? null
    )
  }

  /** Whether an actor may reach a machine: its owner, or a `testMachines.manage` holder. */
  mayReach(actor: Actor, row: MachineRow): boolean {
    return row.owner === actor.label || can(actor, 'testMachines.manage')
  }

  /** A machine the actor may reach; 404 for any other id, whether or not it exists. */
  access(actor: Actor, id: string): MachineRow {
    const row = this.row(id)
    if (row == null || !this.mayReach(actor, row))
      throw new NotFound(`No test machine ${id}`)
    return row
  }

  get(actor: Actor, id: string): TestMachine {
    return this.view(this.access(actor, id))
  }

  /**
   * The actor's own machines, newest first; every machine with `all`. With
   * `live`, only those not destroyed, read through the state index (a
   * master keeps every destroyed machine's row), and a signed-in person's
   * own then include those their API keys made.
   */
  list(actor: Actor, all: boolean, live = false): TestMachine[] {
    const where: string[] = []
    const values: Array<string | number> = []
    if (live) where.push(`state IN (${LIVE_STATES})`)
    if (!all) {
      const person = live && actor.keyId == null ? actor.accountId : undefined
      // `+owner` keeps its index out: with `live` the state index reads less.
      where.push(
        person != null
          ? '(owner=? OR creator_account=?)'
          : live
            ? '+owner=?'
            : 'owner=?',
      )
      values.push(actor.label, ...(person == null ? [] : [person]))
    }
    const listed = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`
    const rows = this.db
      .prepare(
        `SELECT ${VIEW_COLUMNS.join(',')} FROM test_machines${listed} ORDER BY created_at DESC, id`,
      )
      .all(...values) as unknown as ViewRow[]
    // Each listed machine's latest restore, in one query.
    const restores = new Map(
      (
        this.db
          .prepare(
            `SELECT ${RESTORE_COLUMNS} FROM test_restores WHERE id IN (SELECT MAX(id) FROM test_restores${
              listed === ''
                ? ''
                : ` WHERE machine IN (SELECT id FROM test_machines${listed})`
            } GROUP BY machine)`,
          )
          .all(...values) as unknown as LatestRestore[]
      ).map((restore) => [restore.machine, restore]),
    )
    // Every open lease and every held pair, in one query each.
    const leases = this.options.hostAddresses?.()?.openTest() ?? new Map()
    const pairs = this.options.addresses?.()?.openPairs() ?? new Map()
    const monitored = this.monitors?.answers()
    return rows.map((row) =>
      this.view(
        row,
        restores.get(row.id) ?? null,
        hostOf(row.account) == null ? null : (leases.get(row.id) ?? null),
        pairs.get(row.id) ?? null,
        monitored,
      ),
    )
  }

  /**
   * Every machine not destroyed, as the topology read shows it, in one read
   * of the state index. The purpose is on the actor's own machines alone,
   * unless they may manage every one; whose the others are is not said.
   */
  topology(actor: Actor): TopologyVm[] {
    const every = can(actor, 'testMachines.manage')
    const person = actor.keyId == null ? actor.accountId : undefined
    const monitored = this.monitors?.answers()
    return (
      this.db
        .prepare(
          `SELECT ${VIEW_COLUMNS.join(',')},creator_account FROM test_machines WHERE state IN (${LIVE_STATES}) ORDER BY created_at,id`,
        )
        .all() as unknown as Array<
        ViewRow & Pick<MachineRow, 'creator_account'>
      >
    ).map((row) => {
      const mine =
        row.owner === actor.label ||
        (person != null && row.creator_account === person)
      const fields = monitored?.(row)
      return {
        id: row.id,
        ...(row.pool == null ? {} : { pool: row.pool }),
        provider: providerLabel({
          name: row.provider,
          ...(row.account == null ? {} : { account: row.account }),
        }),
        state: row.state,
        platform: { os: row.os, version: row.version, arch: row.arch },
        size: row.size,
        cores: row.cores,
        memoryGb: row.memory_gb,
        createdAt: row.created_at,
        ...(row.ready_at == null ? {} : { readyAt: row.ready_at }),
        expiresAt: fields?.expiresAt ?? row.expires_at,
        ...(row.init_exit == null ? {} : { initExit: row.init_exit }),
        ...(fields?.idleSince == null ? {} : { idleSince: fields.idleSince }),
        ...(fields?.idleEndsAt == null
          ? {}
          : { idleEndsAt: fields.idleEndsAt }),
        ...(fields?.monitor == null ? {} : { monitor: fields.monitor }),
        mine,
        ...(mine || every ? { purpose: row.purpose } : {}),
      }
    })
  }

  /** The latest reading of a machine not destroyed; undefined for no such machine. */
  reading(id: string): Pick<MonitoredFields, 'monitor'> | undefined {
    const row = this.db
      .prepare(
        `SELECT ${VIEW_COLUMNS.join(',')} FROM test_machines WHERE id=? AND state<>'destroyed'`,
      )
      .get(id) as ViewRow | undefined
    if (row == null) return undefined
    const monitor = this.monitors?.answers()(row).monitor
    return monitor == null ? {} : { monitor }
  }

  /** Says a live machine is in use: its idle time starts again. */
  keep(actor: Actor, id: string): TestMachine {
    const { state } = this.access(actor, id)
    if (state !== 'ready' && state !== 'init-failed' && !isHeld(state))
      throw new Conflict(`Test machine ${id} is ${state}`)
    this.touch(id)
    return this.get(actor, id)
  }

  /** The machine is in use now, as when a snapshot of it is asked for or ends. */
  touch(id: string): void {
    this.monitors?.touch(id)
  }

  /**
   * The machines not yet destroyed in a cloud account, for the refusal to
   * remove it: without the account no teardown or orphan sweep reaches them.
   */
  usedBy(account: string): string[] {
    return (
      this.db
        .prepare(
          "SELECT id FROM test_machines WHERE account=? AND state<>'destroyed' ORDER BY created_at, id",
        )
        .all(account) as Array<{ id: string }>
    ).map((row) => `test machine ${row.id}`)
  }

  /**
   * The init output after `after`, at most 1000 chunks. Output reaches it
   * within `OUTPUT_FLUSH_MS`, or `OUTPUT_RETRY_MS` while writes fail. `done`
   * is false while some still waits, but not for writes that fail: who waits
   * for it would wait as long as the disk is full.
   */
  logs(actor: Actor, id: string, after: number): TestMachineLogs {
    const row = this.access(actor, id)
    const chunks = this.db
      .prepare(
        'SELECT seq,at,data FROM test_machine_output WHERE machine=? AND seq>? ORDER BY seq LIMIT 1000',
      )
      .all(id, after) as Array<{ seq: number; at: number; data: string }>
    return {
      state: row.state,
      chunks: chunks.map(({ seq, at, data }) => ({ seq, at, data })),
      done:
        row.state !== 'creating' &&
        row.state !== 'initializing' &&
        (this.unwritten.has(id) || !this.waiting.has(id)) &&
        chunks.length < 1000,
    }
  }

  /**
   * Makes a machine: checks the request, that something makes test
   * machines, the budget and the resolution (over every tester pool, or
   * with `fromSnapshot` over those of the snapshot's own account and
   * regions), reserves the resolved size's first hour against the budget,
   * writes the row `creating` and answers it; the provider, the onward
   * connection and the init script run in the background. A create that
   * loses its pool's last place, or its host's room, to another looks
   * again, over the offers it has, without that pool; one whose pool stops
   * serving test machines meanwhile starts over. Under a holder session,
   * which must be live now and at the insert, the machine is destroyed when
   * the session ends.
   */
  async create(
    actor: Actor,
    input: unknown,
    holder?: string,
  ): Promise<TestMachine> {
    if (holder != null) this.options.holderLive?.(actor, holder)
    for (let tries = 1; ; tries++)
      try {
        return await this.createOnce(actor, input, holder)
      } catch (error) {
        if (!(error instanceof PoolGone)) throw error
        if (tries === 3)
          throw new Conflict(
            `${error.message} any more; send the request again`,
          )
      }
  }

  /** `create`, but for a pool that stops serving meanwhile: that is `PoolGone`. */
  private async createOnce(
    actor: Actor,
    input: unknown,
    holder: string | undefined,
  ): Promise<TestMachine> {
    const setting = this.options.setting()
    const request = machineRequest(
      input,
      setting?.maxTtlMinutes ?? DEFAULT_MAX_TTL_MINUTES,
      {
        maxReadyTimeoutSeconds:
          setting?.maxReadyTimeoutSeconds ?? DEFAULT_MAX_READY_TIMEOUT_SECONDS,
        maxReplaceAttempts:
          setting?.maxReplaceAttempts ?? DEFAULT_MAX_REPLACE_ATTEMPTS,
      },
    )
    if (!this.options.providers.any()) throw new Conflict(NO_TESTER_POOL)
    const budget = this.options.budget()
    // Before any provider is asked: a spent or unreadable budget refuses,
    // unless the request resolves to a VM host, whose machines cost
    // nothing: then only the VM hosts are asked.
    let spent: BudgetRefusal | undefined
    try {
      await this.options.spend.checkBudget(budget, 'testMachines', 0)
    } catch (error) {
      // 409 spent, 503 unreadable: both are held until the resolution.
      if (
        !(error instanceof BudgetRefusal) ||
        (error.status !== 409 && error.status !== 503)
      )
        throw error
      spent = error
    }
    // The address pool's filter, for a request with a pair: a named pair
    // that is unknown or not free is refused here, before any provider is
    // asked; it narrows either resolution to regions with a free pair.
    const addresses = this.options.addresses?.()
    const pairAccept = addresses?.filter(request)
    // A `publicIp` request without a pair: a VM host resolves only while it
    // has a free address.
    const accept = pairAccept ?? this.options.hostAddresses?.()?.filter(request)
    let choose: Choose
    let resolved: Resolved
    let snapshot: string | undefined
    let full = new Map<string, PoolLimit>()
    try {
      if (request.fromSnapshot != null) {
        if (
          spent != null &&
          hostOf(this.snapshots?.find(request.fromSnapshot)?.account) == null
        )
          throw spent
        if (this.snapshots == null)
          throw new NotFound(`No snapshot ${request.fromSnapshot}`)
        ;({ snapshot, choose } = await this.snapshots.resolveFrom(
          request.fromSnapshot,
          request,
          accept,
        ))
      } else choose = await this.offersFor(request, accept, spent != null)
      // Read once the providers have answered: a place may have freed since.
      full = new Map(this.options.room?.full())
      resolved = choose(full)
    } catch (error) {
      // A free VM host's pool that is only full: the budget is not why.
      if (error instanceof MachineRefusal && error.code === POOLS_FULL)
        throw error
      // A VM host's snapshot passed the budget, so its own refusal (a
      // snapshot that does not fit the request, or is not available, or a
      // host that is away) is the answer.
      if (
        request.fromSnapshot != null &&
        hostOf(this.snapshots?.find(request.fromSnapshot)?.account) != null
      )
        throw error
      throw spent ?? error
    }
    for (;;) {
      const onVmHost = hostOf(resolved.provider.account) != null
      if (spent != null && !onVmHost) throw spent
      // The first hour at the resolved size's price, held for a fixed two
      // minutes: concurrent creates are checked one at a time, so the ones
      // past the budget are refused. The hold is no hand-off to the row's
      // own spend, which prorates its minutes: while it lasts the full hour
      // is counted on top of them, an over-count that fails closed. A VM
      // host's machine, at $0, holds nothing.
      const reservation = !onVmHost
        ? await this.options.spend.checkBudget(
            budget,
            'testMachines',
            resolved.size.priceHourly,
          )
        : undefined
      try {
        // Re-checked after the last await, with nothing awaited before the
        // insert: a create that ran across stop() writes no row.
        if (this.stopped)
          throw new Conflict(
            'The master is stopping; make the machine once it is back',
          )
        return this.insert(
          actor,
          request,
          resolved,
          snapshot,
          pairAccept == null ? undefined : addresses,
          holder,
        )
      } catch (error) {
        reservation?.release()
        if (!(error instanceof PoolTaken)) throw error
        // One more pool is full each time, so this ends.
        full.set(error.pool, error.limit)
        resolved = choose(full)
      }
    }
  }

  /** The offers of every tester pool for a request, to choose among. */
  private async offersFor(
    request: MachineRequest,
    accept: OfferFilter | undefined,
    vmHostsOnly = false,
  ): Promise<Choose> {
    const gathered = await this.options.providers.gather({ vmHostsOnly })
    if (gathered.asked > 0 && gathered.answered.length === 0)
      throw new MachineRefusal(
        502,
        noneAnswered(gathered.failed),
        gathered.failed,
      )
    return chooser(
      {
        os: request.os!,
        version: request.version!,
        ...(request.arch == null ? {} : { arch: request.arch }),
        ...(request.lts == null ? {} : { lts: request.lts }),
        ...(request.region == null ? {} : { region: request.region }),
        ...(request.cpuClass == null ? {} : { cpuClass: request.cpuClass }),
        ...Object.fromEntries(
          (
            ['minCores', 'minMemoryGb', 'minDiskGb', ...CAPABILITIES] as const
          ).flatMap((name) =>
            request[name] == null ? [] : [[name, request[name]]],
          ),
        ),
      },
      gathered,
      this.options.setting()?.regions ?? [],
      accept,
    )
  }

  /**
   * Writes the row `creating` (with `from_snapshot`, the snapshot used, its
   * pool's place and the address pair held, all in the same transaction)
   * and answers it;
   * the provider, the onward connection and the init script run in the
   * background.
   */
  private insert(
    actor: Actor,
    request: MachineRequest,
    resolved: Resolved,
    snapshot: string | undefined,
    addresses: MachineAddresses | undefined,
    holder: string | undefined,
  ): TestMachine {
    let id = machineId()
    while (this.row(id) != null) id = machineId()
    const machineKey = sshKeyPair(`mason ${id}`)
    const hostKey = sshKeyPair(id)
    const { offer, size, provider } = resolved
    let dial: { origin: string; pin: string } | undefined
    if (offer.reach === 'outbound') {
      // Refused now, not left creating until the stuck reaper: the agent
      // could never dial back.
      dial = this.options.outbound?.(offer) ?? { origin: '', pin: '' }
      const why = undialable(dial.origin)
      if (why != null)
        throw new MachineRefusal(
          502,
          `An outbound machine's agent cannot dial the master: ${why}`,
        )
    }
    const token =
      offer.reach === 'outbound'
        ? randomBytes(32).toString('base64url')
        : undefined
    // A `publicIp` machine on a VM host leases one of the host's public
    // addresses in its own transaction, and a pair's machine its pair's
    // address (the pool's hold leases it); they alone store `publicIp` true
    // there, so a NAT machine never claims an address of its own.
    const host = hostOf(provider.account)
    const leaseFrom =
      host != null && request.publicIp === true && request.addressPair !== true
        ? host
        : undefined
    const pairLease = host != null && addresses != null
    const capabilities =
      host == null
        ? offer.capabilities
        : { ...offer.capabilities, publicIp: leaseFrom != null || pairLease }
    let leased: string | undefined
    const now = this.now()
    this.options.database.transaction(() => {
      // Counted again with the row's own insert: a build or another create
      // may have taken the last place since the pool was chosen, or a
      // settings save the pool itself.
      if (offer.pool != null) {
        if (!this.options.providers.serves(offer.pool, provider.account))
          throw new PoolGone(`The ${offer.pool} pool serves no test machines`)
        const limit = this.options.room?.full().get(offer.pool)
        if (limit != null) throw new PoolTaken(offer.pool, limit)
        if (!this.hostHolds(resolved)) throw new PoolTaken(offer.pool, 'host')
      }
      // A session that ended since the request came was already reaped.
      if (holder != null) this.options.holderLive?.(actor, holder)
      this.db
        .prepare(
          `INSERT INTO test_machines(id,owner,creator_account,project,purpose,labels,request,os,version,arch,provider,account,region,size,cores,memory_gb,disk_gb,price_hourly,capabilities,reach,host_key,machine_key,reach_token_hash,state,init_script,init_sha256,created_at,expires_at,from_snapshot,pool,holder)
           VALUES(?,?,?,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'creating',?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          actor.label,
          actor.accountId ?? actor.creator ?? null,
          request.purpose,
          JSON.stringify(request.labels),
          JSON.stringify({
            ...request,
            initScript: undefined,
            ...(snapshot == null ? {} : { fromSnapshot: snapshot }),
          }),
          offer.os,
          offer.version,
          offer.arch,
          provider.name,
          provider.account ?? null,
          offer.region,
          size.slug,
          size.cores,
          size.memoryGb,
          size.diskGb,
          size.priceHourly,
          JSON.stringify(capabilities),
          offer.reach,
          hostKey.public,
          machineKey.private,
          token == null ? null : sha256(token),
          request.initScript ?? null,
          request.initScript == null ? null : sha256(request.initScript),
          now,
          now + request.ttlMinutes * 60_000,
          snapshot ?? null,
          offer.pool ?? null,
          holder ?? null,
        )
      this.options.database.audit(actor, 'testMachine.create', id)
      if (addresses != null) addresses.hold(id, request, provider, offer, actor)
      if (leaseFrom != null) leased = this.leaseFor(id, leaseFrom, offer)
      else if (pairLease)
        leased = this.options.hostAddresses?.()?.addressOf(testHolder(id))?.ip
      // Re-checked after the last await: a snapshot deleted meanwhile rolls this back.
      if (snapshot != null) this.snapshots!.use(actor, snapshot)
    })
    // A macOS VM's script runs as its admin account, with sudo.
    const userData = (
      offer.os === 'macos' ? macosBootstrapScript : bootstrapScript
    )({
      id,
      machinePublicKey: machineKey.public,
      hostPrivateKey: hostKey.private,
      hostPublicKey: hostKey.public,
      ...(offer.reach === 'outbound'
        ? {
            outbound: { ...dial!, token: token! },
          }
        : {}),
    })
    this.track(
      this.bringUp(id, provider, async () => {
        return await provider.create(
          {
            name: id,
            region: offer.region,
            size: size.slug,
            image: offer.image,
            tags: machineTags(this.options.masterId, request.labels),
            userData,
            ...(leased == null
              ? {}
              : { wan: { ip: leased, inbound: 'open' as const } }),
          },
          offer,
        )
      }),
    )
    return this.view(this.row(id)!)
  }

  /**
   * Whether a VM host still has room for a machine once those begun since
   * its facts were read have theirs: the test and pool machines being made
   * there whose VMs the facts do not count. Disk is left out, as the host
   * holds none back for a VM still being copied. The host checks the exact
   * room again as it makes the VM.
   */
  private hostHolds({ provider, offer, size }: Resolved): boolean {
    const free = offer.hostRoom
    if (free == null || provider.account == null) return true
    const { masterId } = this.options
    const making = (
      this.db
        .prepare(
          `SELECT id,NULL AS pool,size,os='macos' AS macos FROM test_machines WHERE state='creating' AND account=?
           UNION ALL SELECT id,pool,size,image LIKE 'macos%' FROM cloud_machines WHERE state IN ('creating','pairing') AND account=?`,
        )
        .all(provider.account, provider.account) as Array<{
        id: string | number
        pool: string | null
        size: string
        macos: number
      }>
    ).filter(
      ({ id, pool }) =>
        !free.vms.has(
          pool == null
            ? testVmName(masterId, String(id))
            : poolVmName(masterId, pool, Number(id)),
        ),
    )
    let { cores, memoryGb, macos } = free
    for (const machine of making) {
      const taken = parseLocalSize(machine.size)
      cores -= taken?.cpus ?? 0
      memoryGb -= taken?.memoryGb ?? 0
      macos -= machine.macos
    }
    return (
      size.cores <= cores &&
      size.memoryGb <= memoryGb &&
      (offer.os !== 'macos' || macos > 0)
    )
  }

  /**
   * Leases a public address of a VM host to a machine being made, in its
   * transaction: none free now (another create took the last) is a 422.
   */
  private leaseFor(id: string, host: string, offer: PlatformOffer): string {
    const refusal = new MachineRefusal(
      422,
      `No free public address in a region that offers ${offer.os} ${offer.version}`,
    )
    const hostAddresses = this.options.hostAddresses?.()
    if (hostAddresses == null) throw refusal
    try {
      return hostAddresses.lease(host, testHolder(id))
    } catch (error) {
      if (error instanceof NoFreeAddress) throw refusal
      throw error
    }
  }

  /** The provider a row names, whether or not a tester pool still uses its account. */
  private providerOf(
    row: Pick<MachineRow, 'provider' | 'account'>,
  ): MachineProvider | undefined {
    return this.options.providers
      .all()
      .find(
        (provider) =>
          provider.name === row.provider &&
          (provider.account ?? null) === row.account,
      )
  }

  /**
   * An inbound machine's reach: its address, or for a VM host's machine
   * (`vm:<name>`) a stream through the host's link.
   */
  private inbound(row: ReachRow): MachineReach {
    const address = row.address!
    const port = row.port ?? 22
    if (!address.startsWith('vm:'))
      return { kind: 'inbound', host: address, port }
    return {
      kind: 'tunnel',
      stream: async (): Promise<Duplex> => {
        const provider = this.providerOf(row)
        if (provider?.tunnel == null)
          throw new OnwardError(
            `the VM host of machine ${row.id} is not known`,
            'unreachable',
          )
        // A host whose link is down (its worker restarting) is tried
        // again, as a machine that does not answer yet.
        try {
          return await provider.tunnel(address.slice('vm:'.length), port)
        } catch (error) {
          throw new OnwardError(
            `the VM host of machine ${row.id} did not open a stream: ${(error as Error).message}`,
            'unreachable',
          )
        }
      },
    }
  }

  /** How the onward connection reaches a row's machine. */
  private target(row: ReachRow): OnwardTarget {
    const reach: MachineReach =
      row.reach === 'outbound'
        ? {
            kind: 'outbound',
            stream: async (): Promise<Duplex> => {
              if (this.options.outboundStream == null)
                throw new OnwardError(
                  `machine ${row.id} is not connected`,
                  'unreachable',
                )
              return await this.options.outboundStream(row.id)
            },
          }
        : this.inbound(row)
    return {
      id: row.id,
      reach,
      hostKey: row.host_key,
      machineKey: row.machine_key,
    }
  }

  /** A row, re-read; undefined once it is no longer `creating` or the master stopped. */
  private creating(id: string): MachineRow | undefined {
    if (this.stopped) return undefined
    const row = this.row(id)
    return row?.state === 'creating' ? row : undefined
  }

  /**
   * Has the provider make the machine (unless `make` is none: a restarted
   * master's machine the provider already made), waits for its address,
   * then probes it: each pass is a fresh onward connection (authenticated
   * against the pinned host key) that runs the provider's readiness check.
   * `readyPasses` passes in a row, `readyGapMs` apart, make it ready; a
   * failure, or a pass that ends past the attempt's deadline, starts the
   * count again after `retryMs`. The last pass's
   * connection runs the init script. An attempt that has not passed within
   * the request's `readyTimeoutSeconds` of the provider reporting it running
   * is replaced under the same id while `replaceAttempts` allow, else
   * destroyed `unready:`.
   */
  private async bringUp(
    id: string,
    provider: MachineProvider,
    make?: () => Promise<MadeMachine>,
  ): Promise<void> {
    const retryMs = this.options.retryMs ?? 5000
    const readyPasses = this.options.readyPasses ?? 3
    const readyGapMs = this.options.readyGapMs ?? 5000
    let attached = false
    let passes = 0
    if (make != null) {
      const first = this.row(id)
      if (first == null) return
      if (!(await this.made(id, provider, make, first.created_at))) return
    }
    for (;;) {
      // A machine creating past stuckMs is the reaper's (testMachines
      // stuck); its destroy ends this loop.
      const row = this.creating(id)
      if (row == null) return
      const deadline = this.readyDeadline(row)
      if (deadline != null && this.now() >= deadline) {
        if (!(await this.unready(row, provider, make))) return
        // A new droplet: its pair is assigned and its probe counted afresh.
        attached = false
        passes = 0
        continue
      }
      if (row.reach === 'inbound' && row.address == null) {
        let setupFailed: string | undefined
        const machine = await provider
          .get(row.provider_id!)
          .catch((error: unknown) => {
            // A first-boot script that failed fails the same way again.
            if ((error as ProviderError).kind === 'setup')
              setupFailed = (error as Error).message
            this.lastFailure.set(id, (error as Error).message)
            return undefined
          })
        if (setupFailed != null) {
          await this.destroy(
            masterActor('master create-failed'),
            id,
            `create-failed: ${setupFailed}`,
          )
          return
        }
        if (machine?.status === 'active' && machine.address != null) {
          this.db
            .prepare('UPDATE test_machines SET address=?, port=? WHERE id=?')
            .run(machine.address, machine.port ?? null, id)
          // Running now: the attempt's ready deadline starts.
          if (!this.readySince.has(id) && !this.bootUnknown.has(id))
            this.readySince.set(id, this.now())
        } else {
          if (machine != null)
            this.lastFailure.set(id, 'the provider has not started it')
          await this.sleep(retryMs)
          continue
        }
      }
      // A held pair is assigned once the address is known, before the
      // first SSH attempt and the init script.
      if (!attached) {
        attached = true
        if (!(await this.attachPair(id))) return
        // An assign can take minutes (a droplet still settling refuses it)
        // and no probe runs meanwhile: the window starts after it.
        if (this.readySince.has(id)) this.readySince.set(id, this.now())
      }
      const current = this.row(id)!
      const check =
        provider.readinessCheck?.(
          { os: current.os, version: current.version, arch: current.arch },
          current.address ?? undefined,
        ) ?? 'true'
      let failure: string | undefined
      try {
        failure = await this.options.onward.use(
          this.target(current),
          async (client) => {
            // The pinned host key answered, so a first boot has ended.
            if (!this.readySince.has(id)) this.readySince.set(id, this.now())
            const failed = await this.readiness(client, check)
            if (failed != null) return failed
            // Judged as the check ends: a pass past the deadline is none,
            // and one in time stands however long the script then takes.
            const due = this.readyDeadline(current)
            if (due != null && this.now() >= due)
              return 'the readiness check passed only after the ready timeout'
            if (++passes < readyPasses) return undefined
            await this.authenticated(id, client)
            return undefined
          },
        )
      } catch (error) {
        if (!(error instanceof OnwardError)) throw error
        failure = error.message
      }
      if (failure != null) {
        passes = 0
        this.lastFailure.set(id, failure)
        await this.probeWait(id, retryMs)
        continue
      }
      if (passes >= readyPasses) {
        this.lastFailure.delete(id)
        return
      }
      await this.probeWait(id, readyGapMs)
    }
  }

  /**
   * Assigns a machine's held pair. A failure that passes by itself (no
   * answer, a rate limit, a 5xx, an assign not done in its 90 s) is tried
   * again as a create's is (`retryWait`), while the next try starts within
   * the stuck window since the provider made the machine: the pair is still
   * held, and the address is read before each assign, so one that took
   * although its answer was lost is not posted again. Any other failure, or
   * one past the window, destroys the machine. False when it was destroyed
   * or the master stopped.
   */
  private async attachPair(id: string): Promise<boolean> {
    const since = this.madeAt.get(id) ?? this.now()
    const deadline = since + (this.options.stuckMs ?? 15 * 60_000)
    for (let attempt = 1; ; attempt++) {
      try {
        this.attaching.set(id, this.now())
        try {
          await this.options.addresses?.()?.attach(id)
        } finally {
          this.attaching.delete(id)
        }
        return this.creating(id) != null
      } catch (error) {
        // Destroyed meanwhile, or the master stopped: its next start asks again.
        if (this.creating(id) == null) return false
        const message = (error as Error).message
        const waitMs =
          isTransient(error) || isAssignLate(error)
            ? this.retryWait(error, attempt, deadline)
            : undefined
        if (waitMs == null) {
          await this.destroy(
            masterActor('master create-failed'),
            id,
            `create-failed: ${message}${attempt > 1 ? ` (after ${attempt} attempts)` : ''}`,
          )
          return false
        }
        this.lastFailure.set(id, message)
        this.log(
          `Test machine ${id}: assigning its address pair failed: ${message}; trying again in ${waitMs / 1000} s`,
        )
        await this.backoff(id, waitMs)
        if (this.creating(id) == null) return false
      }
    }
  }

  /**
   * Has the provider make one attempt's droplet, its create retries
   * windowed from `attemptStart`, and records the answer: the stuck window
   * runs from now, and the ready deadline too when the answer has the
   * machine running (`active` with an address; any answer of an outbound
   * one's). One not running yet, as an adopted droplet can be, is recorded
   * without its address, so `bringUp` asks until it is. False when the
   * machine was destroyed or the master stopped.
   */
  private async made(
    id: string,
    provider: MachineProvider,
    make: () => Promise<MadeMachine>,
    attemptStart: number,
  ): Promise<boolean> {
    const made = await this.makeMachine(id, provider, make, attemptStart)
    if (made == null) return false
    const address = made.status === 'active' ? made.address : undefined
    // Recorded even while the master stops, so a restart finds the machine.
    this.db
      .prepare(
        'UPDATE test_machines SET provider_id=?, address=?, port=? WHERE id=?',
      )
      .run(
        made.id,
        address ?? null,
        address == null ? null : (made.port ?? null),
        id,
      )
    const now = this.now()
    this.madeAt.set(id, now)
    if (address != null || this.row(id)?.reach === 'outbound')
      this.readySince.set(id, now)
    made.recorded()
    return true
  }

  /** The request a row stores, as far as the ready deadline reads it. */
  private readyTerms(row: Pick<MachineRow, 'request'>): {
    timeoutMs: number
    replaceAttempts: number
  } {
    const request = JSON.parse(row.request) as Partial<MachineRequest>
    return {
      timeoutMs:
        (request.readyTimeoutSeconds ?? DEFAULT_READY_TIMEOUT_SECONDS) * 1000,
      replaceAttempts: request.replaceAttempts ?? 0,
    }
  }

  /** When the current attempt must have passed the probe; none until it runs. */
  private readyDeadline(
    row: Pick<MachineRow, 'id' | 'request'>,
  ): number | undefined {
    const since = this.readySince.get(row.id)
    return since == null ? undefined : since + this.readyTerms(row).timeoutMs
  }

  /**
   * The current attempt missed its ready deadline. With attempts left (and
   * `make`: a restarted master cannot rebuild the user data), its droplet
   * is taken down (`discard`), and `made` asks the provider for the next
   * attempt's under the same id; true once its answer is recorded.
   * Otherwise the machine is destroyed `unready:`.
   */
  private async unready(
    row: MachineRow,
    provider: MachineProvider,
    make: (() => Promise<MadeMachine>) | undefined,
  ): Promise<boolean> {
    const id = row.id
    const { timeoutMs, replaceAttempts } = this.readyTerms(row)
    const failure =
      this.lastFailure.get(id) ?? 'the machine never answered over SSH'
    if (make == null || row.attempt > replaceAttempts) {
      await this.destroy(
        masterActor('master unready'),
        id,
        `unready: ${failure} (after ${row.attempt} attempt${row.attempt === 1 ? '' : 's'})`,
      )
      return false
    }
    this.options.onward.close(id)
    // The stuck window runs from here, then from the new attempt's start:
    // `making` does not shield the machine during a backoff of either.
    this.madeAt.set(id, this.now())
    this.readySince.delete(id)
    if (!(await this.discard(row, provider))) return false
    // Destroyed, or the master stopped, since: no create follows. Nothing
    // is awaited from here until `makeMachine` holds a `making` entry.
    if (this.creating(id) == null) return false
    const start = this.now()
    this.madeAt.set(id, start)
    // The old droplet's failure is not the new one's.
    this.lastFailure.delete(id)
    this.log(
      `Test machine ${id}: attempt ${row.attempt} did not pass the readiness probe in ${timeoutMs / 1000} s (${failure}); replacing it`,
    )
    return await this.made(id, provider, make, start)
  }

  /**
   * Takes an unready attempt's droplet down for the next attempt: its pair
   * detached, the droplet destroyed at the provider, and the row cleared
   * and moved to the next attempt. A failure of either that passes by
   * itself (a transient one, a droplet with another event pending, an
   * unassign past its 90 s) is tried again as a create's is (`retryWait`),
   * within the stuck window from now;
   * any other, or one past the window, destroys the machine `unready:`.
   * Each try holds a `making` entry, so a racing destroy waits for its end;
   * one during a backoff ends the wait and destroys the droplet itself.
   * False when the machine was destroyed or the master stopped.
   */
  private async discard(
    row: MachineRow,
    provider: MachineProvider,
  ): Promise<boolean> {
    const id = row.id
    const deadline = this.now() + (this.options.stuckMs ?? 15 * 60_000)
    for (let attempt = 1; ; attempt++) {
      let release!: () => void
      this.making.set(id, new Promise<void>((resolve) => (release = resolve)))
      const done = (): void => {
        release()
        this.making.delete(id)
      }
      try {
        // Both are safe to repeat: a detached pair is left alone, and a
        // droplet already gone counts as destroyed.
        await this.options.addresses?.()?.detach(id)
        if (row.provider_id != null) await provider.destroy(row.provider_id)
      } catch (error) {
        done()
        // A racing destroy's teardown, or the next start, has the droplet.
        if (this.creating(id) == null) return false
        const message = (error as Error).message
        const passing =
          isTransient(error) || isPendingEvent(error) || isUnassignLate(error)
        const waitMs = passing
          ? this.retryWait(error, attempt, deadline)
          : undefined
        if (waitMs == null) {
          // The teardown destroys the droplet, as it does any machine's.
          await this.destroy(
            masterActor('master unready'),
            id,
            `unready: ${message}`,
          )
          return false
        }
        this.lastFailure.set(id, message)
        this.log(
          `Test machine ${id}: taking down the droplet of attempt ${row.attempt} failed: ${message}; trying again in ${waitMs / 1000} s`,
        )
        await this.backoff(id, waitMs)
        if (this.creating(id) == null) return false
        continue
      }
      try {
        return this.discardedRow(row)
      } finally {
        done()
      }
    }
  }

  /**
   * Records that an attempt's droplet is destroyed, and moves the row to
   * the next attempt; false, and no next attempt, when the machine was
   * destroyed or the master stopped meanwhile. The old droplet is gone
   * either way: a destroy that landed finds none to destroy a second time.
   */
  private discardedRow(row: MachineRow): boolean {
    const id = row.id
    if (row.provider_id != null) {
      const discarded = this.discarded.get(id) ?? new Set<string>()
      discarded.add(row.provider_id)
      this.discarded.set(id, discarded)
    }
    return this.options.database.transaction((): boolean => {
      this.db
        .prepare(
          'UPDATE test_machines SET provider_id=NULL, address=NULL, port=NULL WHERE id=?',
        )
        .run(id)
      if (this.creating(id) == null) return false
      this.db
        .prepare('UPDATE test_machines SET attempt=attempt+1 WHERE id=?')
        .run(id)
      this.options.database.audit(
        masterActor('master replace'),
        'testMachine.replace',
        id,
      )
      return true
    })
  }

  /**
   * How long to wait after the `attempt`-th failure of a provider call: the
   * wait the provider asked for, else (or when that wait would end past
   * `deadline`) min(5 s × 2^(n−1), 60 s); undefined when the next try would
   * not start before `deadline`.
   */
  private retryWait(
    error: unknown,
    attempt: number,
    deadline: number,
  ): number | undefined {
    const backoffMs = Math.min(5000 * 2 ** (attempt - 1), 60_000)
    const hinted = (error as ProviderError).retryAfterMs
    // A hint past the window is no reason to give up: the backoff is
    // tried. Nor is one under a second (Retry-After 0, a past date, a
    // reset behind the master's clock) a wait: retrying at once would
    // hammer the rate-limited account, so the backoff is waited.
    const waitMs =
      hinted != null && hinted >= MIN_HINT_MS && this.now() + hinted < deadline
        ? hinted
        : backoffMs
    return this.now() + waitMs < deadline ? waitMs : undefined
  }

  /**
   * Runs a readiness check on a probe's connection: undefined when it
   * exited 0, else why it failed (its exit and the start of its output).
   */
  private async readiness(
    client: SshClient,
    check: string,
  ): Promise<string | undefined> {
    let output = ''
    let guard: NodeJS.Timeout | undefined
    try {
      const ran = await Promise.race([
        this.exec(
          client,
          check,
          undefined,
          (text) => {
            if (output.length < 200) output += text
          },
          READY_CHECK_MS,
        ),
        // A channel that never closes (a dead peer) still ends the check.
        new Promise<{ timedOut: true }>((resolve) => {
          guard = setTimeout(
            () => resolve({ timedOut: true }),
            READY_CHECK_MS + 1000,
          )
        }),
      ])
      if (ran.timedOut)
        return `the readiness check ran past ${READY_CHECK_MS / 1000} s`
      if (ran.exit === 0) return undefined
      const shown = output.slice(0, 200).trim()
      return `the readiness check ${ran.exit == null ? 'ended with no exit status' : `exited ${ran.exit}`}${shown === '' ? '' : `: ${shown}`}`
    } catch (error) {
      return `the readiness check could not run: ${(error as Error).message}`
    } finally {
      clearTimeout(guard)
    }
  }

  /**
   * Has the provider make the machine, trying again after a rate limit or
   * a provider failure (and, for a replacement, a refusal for the account's
   * limit or a VM host's for room): it waits as `retryWait` says, while the
   * next attempt starts inside the stuck window from `attemptStart` (the row's creation, or a replacement's
   * start). Once a provider failure has been seen, each attempt first looks
   * for a droplet named with the machine's id under the master's tag (the
   * answer lost after the provider made it), not one a replacement
   * destroyed, and adopts it, until a look
   * finds none. Any other error, or one past the window, destroys the
   * machine `create-failed`. Undefined
   * when the machine was destroyed or the master stopped; else the
   * provider's answer, and `recorded` to call once it is stored.
   */
  private async makeMachine(
    id: string,
    provider: MachineProvider,
    make: () => Promise<MadeMachine>,
    attemptStart: number,
  ): Promise<(MadeMachine & { recorded: () => void }) | undefined> {
    const stuckMs = this.options.stuckMs ?? 15 * 60_000
    let lookFirst = false
    for (let attempt = 1; ; attempt++) {
      // A teardown meanwhile waits until this attempt's answer is recorded;
      // none waits out the backoff between attempts.
      let recorded!: () => void
      this.making.set(id, new Promise<void>((resolve) => (recorded = resolve)))
      const done = (): void => {
        recorded()
        this.making.delete(id)
      }
      try {
        if (lookFirst) {
          const found = await this.adopted(id, provider)
          if (found != null) return { ...found, recorded: done }
          lookFirst = false
          // Destroyed while the listing ran: no create follows.
          if (this.creating(id) == null) {
            done()
            return undefined
          }
        }
        const made = await make()
        return { ...made, recorded: done }
      } catch (error) {
        done()
        const message = (error as Error).message
        const row = this.creating(id)
        if ((error as ProviderError).kind === 'unavailable') {
          lookFirst = true
          this.unanswered.add(id)
        }
        // A replacement's create follows its old droplet's destroy at once,
        // so a refusal for the account's limit is waited out too, should the
        // provider count that droplet until its deletion is done; and one
        // for room, which another create on the VM host took in between.
        const { kind } = error as ProviderError
        const passing =
          isTransient(error) ||
          ((kind === 'quota' || kind === 'capacity') && (row?.attempt ?? 1) > 1)
        const waitMs =
          passing && row != null
            ? this.retryWait(error, attempt, attemptStart + stuckMs)
            : undefined
        if (waitMs != null) {
          this.lastFailure.set(id, message)
          this.log(
            `Test machine ${id}: create attempt ${attempt} failed: ${message}; trying again in ${waitMs / 1000} s`,
          )
          await this.backoff(id, waitMs)
          if (this.creating(id) == null) return undefined
          continue
        }
        await this.destroy(
          masterActor('master create-failed'),
          id,
          `create-failed: ${message}${attempt > 1 ? ` (after ${attempt} attempts)` : ''}`,
        )
        return undefined
      }
    }
  }

  /**
   * The droplet a lost create answer made, named with the machine's id
   * under the master's tag; never one a replacement destroyed, which the
   * provider may still list.
   */
  private async adopted(
    id: string,
    provider: MachineProvider,
    adopting = true,
  ): Promise<MadeMachine | undefined> {
    const discarded = this.discarded.get(id)
    const found = (
      await provider.list(`mason-tm-${this.options.masterId}`)
    ).find(
      (machine) => machine.name === id && discarded?.has(machine.id) !== true,
    )
    if (found != null)
      this.log(
        `Test machine ${id}: ${adopting ? 'adopted' : 'destroying'} ${found.id}, made by an unanswered create`,
      )
    return found
  }

  /** The onward connection authenticated: run the script, or the machine is ready. */
  private async authenticated(id: string, client: SshClient): Promise<void> {
    const row = this.creating(id)
    if (row == null) return
    const now = this.now()
    if (row.init_script == null) {
      this.db
        .prepare(
          "UPDATE test_machines SET state='ready', ready_at=?, reason=NULL WHERE id=? AND state='creating'",
        )
        .run(now, id)
      return
    }
    this.db
      .prepare(
        "UPDATE test_machines SET state='initializing', reason=NULL WHERE id=? AND state='creating'",
      )
      .run(id)
    const outcome = await this.runInit(id, client, row.init_script)
    if (this.stopped) return
    const current = this.row(id)
    if (current?.state !== 'initializing') return
    if (outcome.exit === 0)
      this.db
        .prepare(
          "UPDATE test_machines SET state='ready', ready_at=?, init_exit=0 WHERE id=? AND state='initializing'",
        )
        .run(this.now(), id)
    else
      this.db
        .prepare(
          "UPDATE test_machines SET state='init-failed', init_exit=?, reason=? WHERE id=? AND state='initializing'",
        )
        .run(outcome.exit ?? null, outcome.reason, id)
  }

  /**
   * Takes output, up to the cap; past it one line says so. It only waits
   * here for `flushOutput`: a script's lines come as a packet each, hundreds
   * in one turn of the event loop, and a commit for each, which waits for
   * the disk, would hold up everything else the master does.
   */
  private append(id: string, data: string): void {
    if (data === '' || this.stopped) return
    let kept = this.outputBytes.get(id)
    if (kept == null) {
      const row = this.db
        .prepare(
          'SELECT COALESCE(SUM(length(CAST(data AS BLOB))),0) AS bytes FROM test_machine_output WHERE machine=?',
        )
        .get(id) as { bytes: number }
      kept = row.bytes
    }
    // Past the cap, the line saying so is written once.
    if (kept > OUTPUT_BYTES) return
    const bytes = Buffer.byteLength(data, 'utf8')
    const text = kept + bytes > OUTPUT_BYTES ? OUTPUT_CUT : data
    this.outputBytes.set(id, text === OUTPUT_CUT ? Infinity : kept + bytes)
    const texts = this.waiting.get(id)
    if (texts == null) this.waiting.set(id, [text])
    else texts.push(text)
    this.flushSoon()
  }

  private flushSoon(): void {
    this.flushing ??= setTimeout(
      () => this.flushOutput(),
      this.unwritten.size > 0 ? OUTPUT_RETRY_MS : OUTPUT_FLUSH_MS,
    )
  }

  /**
   * Writes all output that waits in one transaction. When that fails, each
   * machine's is written alone, so that one that does not fit holds up no
   * other; not when the database is locked, which each would wait out. What
   * still fails waits for the next try; a master that stops makes none.
   */
  private flushOutput(): void {
    clearTimeout(this.flushing)
    this.flushing = undefined
    if (this.waiting.size === 0) return
    let failure = this.writeOutput([...this.waiting])
    if (failure != null && !isLocked(failure) && this.waiting.size > 1) {
      failure = undefined
      for (const entry of [...this.waiting])
        failure = this.writeOutput([entry]) ?? failure
    }
    if (failure == null) return
    if (this.stopped) {
      this.waiting.clear()
      this.log(
        `The last init output of test machines could not be written, and is lost: ${failure.message}`,
      )
      return
    }
    if (this.unwritten.size === 0)
      this.log(
        `The init output of test machines could not be written, and is kept for the next try: ${failure.message}`,
      )
    for (const id of this.waiting.keys()) this.unwritten.add(id)
    this.flushSoon()
  }

  /**
   * Writes these machines' output in one transaction, a chunk a machine, and
   * the line that says its output was cut as a chunk of its own. Answers why
   * it could not; the output then still waits.
   */
  private writeOutput(entries: Array<[string, string[]]>): Error | undefined {
    try {
      this.options.database.transaction(() => {
        const insert = this.db.prepare(
          'INSERT INTO test_machine_output(machine,seq,at,data) VALUES(?,(SELECT COALESCE(MAX(seq),0)+1 FROM test_machine_output WHERE machine=?),?,?)',
        )
        for (const [id, texts] of entries) {
          const cut = texts.at(-1) === OUTPUT_CUT
          const text = (cut ? texts.slice(0, -1) : texts).join('')
          if (text !== '') insert.run(id, id, this.now(), text)
          if (cut) insert.run(id, id, this.now(), OUTPUT_CUT)
        }
      })
    } catch (error) {
      return error as Error
    }
    for (const [id] of entries) {
      this.waiting.delete(id)
      this.unwritten.delete(id)
    }
    return undefined
  }

  /**
   * Runs one command on the machine: its stdin, its output to `onData`, its
   * exit status (undefined when it ended without one). `timeoutMs` and
   * `signal` kill it and close its channel.
   */
  private async exec(
    client: SshClient,
    command: string,
    input: string | undefined,
    onData?: (text: string, from: 'stdout' | 'stderr') => void,
    timeoutMs?: number,
    abort?: AbortSignal,
  ): Promise<{ exit?: number; timedOut: boolean; signal?: string }> {
    return await new Promise((resolve, reject) => {
      client.exec(command, (error, stream) => {
        if (error != null) {
          reject(error)
          return
        }
        const out = new StringDecoder('utf8')
        const err = new StringDecoder('utf8')
        let exit: number | undefined
        let signal: string | undefined
        let timedOut = false
        const kill = (): void => {
          stream.signal('KILL')
          stream.close()
        }
        const timer =
          timeoutMs == null
            ? undefined
            : setTimeout(() => {
                timedOut = true
                kill()
              }, timeoutMs)
        if (abort?.aborted === true) kill()
        abort?.addEventListener('abort', kill, { once: true })
        stream.on('data', (chunk: Buffer) =>
          onData?.(out.write(chunk), 'stdout'),
        )
        stream.stderr.on('data', (chunk: Buffer) =>
          onData?.(err.write(chunk), 'stderr'),
        )
        stream.on('exit', (code: number | null, name?: string) => {
          if (code != null) exit = code
          if (name != null) signal = name
        })
        stream.on('close', () => {
          clearTimeout(timer)
          abort?.removeEventListener('abort', kill)
          onData?.(out.end(), 'stdout')
          onData?.(err.end(), 'stderr')
          resolve({
            ...(exit == null ? {} : { exit }),
            ...(signal == null ? {} : { signal }),
            timedOut,
          })
        })
        if (input != null) stream.end(input)
        else stream.end()
      })
    })
  }

  /** Writes the script, runs it as root under a login shell, keeps its output, then deletes it. */
  private async runInit(
    id: string,
    client: SshClient,
    script: string,
  ): Promise<{ exit?: number; reason: string }> {
    const timeoutMs = this.options.initTimeoutMs ?? 60 * 60_000
    try {
      const upload = await this.exec(
        client,
        'umask 077 && cat > /root/.mason-init && chmod 700 /root/.mason-init',
        script,
      )
      if (upload.exit !== 0)
        return {
          ...(upload.exit == null ? {} : { exit: upload.exit }),
          reason: 'the init script could not be written to the machine',
        }
      const ip = this.options.hostAddresses?.()?.addressOf(testHolder(id))?.ip
      const pairEnv = this.options.addresses?.()?.initEnv(id)
      const env =
        ip == null && pairEnv == null
          ? undefined
          : { ...pairEnv, ...(ip == null ? {} : { MASON_PUBLIC_IP: ip }) }
      const ran = await this.exec(
        client,
        `${
          env == null
            ? ''
            : `env ${Object.entries(env)
                .map(([name, value]) => `${name}=${quoted(value)}`)
                .join(' ')} `
        }bash -l -c '/root/.mason-init'`,
        undefined,
        (text) => this.append(id, text),
        timeoutMs,
      )
      await this.exec(client, 'rm -f /root/.mason-init', undefined).catch(
        () => undefined,
      )
      if (ran.timedOut)
        return {
          reason: `the init script ran past ${Math.round(timeoutMs / 60_000)} minutes`,
        }
      if (ran.exit == null)
        return {
          reason:
            ran.signal == null
              ? 'the connection to the machine was lost while the init script ran'
              : `the init script was killed by ${ran.signal}`,
        }
      return {
        exit: ran.exit,
        reason: ran.exit === 0 ? '' : `the init script exited ${ran.exit}`,
      }
    } catch (error) {
      return {
        reason: `the connection to the machine was lost while the init script ran: ${(error as Error).message}`,
      }
    } finally {
      // Before the machine's end state: who reads that reads all the output,
      // unless the write fails.
      this.flushOutput()
    }
  }

  /**
   * Runs `body` on a live machine's onward connection (the relay's
   * sessions). Once a machine has authenticated, meeting another host key
   * is fatal: the machine is destroyed as `host-key-mismatch`.
   */
  async connect<T>(
    id: string,
    body: (client: SshClient) => Promise<T>,
  ): Promise<T> {
    const row = this.row(id)
    if (row == null || !isLive(row.state) || row.state === 'creating')
      throw new Error(`machine ${id} is not ready`)
    try {
      return await this.options.onward.use(this.target(row), body)
    } catch (error) {
      if (error instanceof OnwardError && error.kind === 'host-key')
        await this.destroy(
          masterActor('master host-key-mismatch'),
          id,
          'host-key-mismatch',
        )
      throw error
    }
  }

  /**
   * Ends a machine: `destroying`, its connection closed, the provider's
   * machine destroyed (the fixture reset), then `destroyed` with the
   * script deleted. Racing calls share one teardown; the provider is asked
   * once.
   */
  async destroy(
    actor: Actor,
    id: string,
    reason?: string,
  ): Promise<TestMachine> {
    const started = this.db
      .prepare(
        `UPDATE test_machines SET state='destroying', reason=COALESCE(?,reason)
         WHERE id=? AND state IN ('creating','initializing','ready','init-failed','snapshotting','restoring')`,
      )
      .run(reason ?? null, id)
    if (Number(started.changes) > 0) {
      this.options.database.audit(actor, 'testMachine.destroy', id)
      this.tearDown([id])
    }
    return this.view(this.row(id)!)
  }

  /** Starts the teardown of machines just marked `destroying`. */
  tearDown(ids: string[]): void {
    for (const id of ids) {
      const teardown = this.teardown(id)
      this.destroys.set(id, teardown)
      this.track(teardown)
      // `track` logs a failure; this second chain must not rethrow it, or
      // the rejection goes unhandled and Node ends the master.
      const forget = (): void => {
        if (this.destroys.get(id) === teardown) this.destroys.delete(id)
      }
      void teardown.then(forget, forget)
    }
  }

  /**
   * Marks the machines of every reaped holder session `destroying`, in the
   * caller's transaction, and answers them by session. The caller starts
   * their `tearDown` once that has committed; the teardown source does when
   * the master stopped first. A machine held by a snapshot or a restore is
   * left for a later call. Each frees its address pair as any destroy does.
   */
  endHolderMachines(): Map<string, string[]> {
    const rows = this.db.prepare(END_HOLDER_MACHINES).all() as Array<{
      id: string
      holder: string
    }>
    const found = new Map<string, string[]>()
    for (const { id, holder } of rows) {
      this.options.database.audit(
        masterActor('reaper holder'),
        'testMachine.destroy',
        id,
      )
      found.set(holder, [...(found.get(holder) ?? []), id])
    }
    return found
  }

  /**
   * An outbound machine's agent connected: a machine being made is tried
   * at once, and a live one's reason no longer says it is away.
   */
  outboundConnected(id: string): void {
    this.db
      .prepare(
        "UPDATE test_machines SET reason=NULL WHERE id=? AND reason=? AND state='ready'",
      )
      .run(id, `machine ${id} is not connected`)
    for (const wake of [...this.sleepers]) wake()
    this.probeWaits.get(id)?.()
  }

  /** An outbound machine's agent went away: a ready machine's reason says so. */
  outboundLost(id: string): void {
    this.db
      .prepare(
        "UPDATE test_machines SET reason=? WHERE id=? AND state='ready' AND reach='outbound'",
      )
      .run(`machine ${id} is not connected`, id)
  }

  /** Waits for a machine's teardown, when one runs. */
  async settled(id: string): Promise<void> {
    await this.destroys.get(id)?.catch(() => undefined)
  }

  private async teardown(id: string): Promise<void> {
    this.emit('destroying', id)
    this.options.onward.close(id)
    for (const wake of [...this.sleepers]) wake()
    this.backoffs.get(id)?.()
    this.probeWaits.get(id)?.()
    // A machine the provider is still making is destroyed once it answers.
    await this.making.get(id)
    const row = this.row(id)!
    if (row.provider_id != null) {
      const provider = this.providerOf(row)
      if (provider == null)
        throw new Error(
          `${id}'s provider ${providerLabel({ name: row.provider, ...(row.account == null ? {} : { account: row.account }) })} is gone; destroy ${row.provider_id} by hand`,
        )
      await provider.destroy(row.provider_id)
    } else if (
      this.options.hostAddresses?.()?.addressOf(testHolder(id)) != null
    ) {
      // A VM host's machine with a public address and no VM id: whatever
      // its create's error, before or after a restart, the node may still
      // be making the VM with the address's MAC. It is destroyed by name
      // (one never made answers at once) before the lease goes, and the
      // teardown fails, for the reaper to run again, while its host is
      // not known.
      const provider = this.providerOf(row)
      if (provider?.destroyNamed == null)
        throw new Error(
          `${id}'s VM host is not known now; its VM is destroyed before its public address is freed`,
        )
      await provider.destroyNamed(id)
    } else if (this.unanswered.has(id)) await this.destroyUnanswered(row)
    this.unanswered.delete(id)
    if (this.stopped) return
    // The VM is gone (or was never made): its public address is free again.
    this.options.database.transaction(() => {
      this.options
        .hostAddresses?.()
        ?.release(
          testHolder(id),
          row.reason?.startsWith('create-failed') === true
            ? 'create-failed'
            : 'destroy',
        )
      this.db
        .prepare(
          "UPDATE test_machines SET state='destroyed', destroyed_at=?, init_script=NULL WHERE id=? AND state='destroying'",
        )
        .run(this.now(), id)
    })
    this.lastFailure.delete(id)
    this.outputBytes.delete(id)
    this.readySince.delete(id)
    this.bootUnknown.delete(id)
    this.discarded.delete(id)
  }

  /**
   * A machine with no provider id whose create may have been made
   * unanswered: a droplet named with its id under the master's tag is
   * destroyed. A listing that fails is logged; the orphan reap finds it.
   */
  private async destroyUnanswered(row: MachineRow): Promise<void> {
    const provider = this.providerOf(row)
    if (provider == null) return
    // A VM host may still be making the VM, with its public address's MAC:
    // it is destroyed by name, and a failure (a create still under way, the
    // host away) fails the teardown, which the reaper runs again. Its
    // address stays leased until then.
    if (provider.destroyNamed != null) {
      await provider.destroyNamed(row.id)
      return
    }
    try {
      const found = await this.adopted(row.id, provider, false)
      if (found != null) await provider.destroy(found.id)
    } catch (error) {
      this.log(
        `Test machine ${row.id}: a droplet an unanswered create made could not be looked for or destroyed; the orphan reap destroys it: ${(error as Error).message}`,
      )
    }
  }

  /** The machines' spend: hours alive in the span × the stored hourly price. */
  spendSource(): SpendSource {
    return {
      kind: 'testMachines',
      spends: (start): boolean =>
        this.db
          .prepare(
            'SELECT 1 FROM test_machines WHERE destroyed_at IS NULL OR destroyed_at>? LIMIT 1',
          )
          .get(start) != null,
      rows: (start, end, { callers = false } = {}): Promise<ChargedRow[]> =>
        Promise.resolve(
          (
            this.db
              .prepare(
                `SELECT id,owner,project,provider,account,price_hourly,created_at,destroyed_at${callers ? ',labels' : ''} FROM test_machines WHERE created_at<? AND (destroyed_at IS NULL OR destroyed_at>?)`,
              )
              .all(end, start) as Array<{
              id: string
              owner: string
              project: string | null
              provider: string
              account: string | null
              price_hourly: number
              created_at: number
              destroyed_at: number | null
              labels?: string
            }>
          ).map((row) => {
            const hours = hoursWithin(
              row.created_at,
              row.destroyed_at ?? end,
              start,
              end,
            )
            return {
              kind: 'testMachines',
              owner: row.owner,
              ...(row.project == null ? {} : { project: row.project }),
              ...(row.labels == null
                ? {}
                : { labels: JSON.parse(row.labels) as string[] }),
              hours,
              dollars: hours * row.price_hourly,
              item: row.id,
              // One of no account is its provider's.
              account: row.account ?? row.provider,
              category: 'testMachines',
            }
          }),
        ),
    }
  }

  /**
   * The reaper's sources: machines past their TTL, machines stuck
   * creating, teardowns a failure left `destroying`, and orphans: this
   * master's tagged machines with no live row, in the accounts a row still
   * in use or destroyed in the last day names, once two listings both show
   * them. The accounts are listed at most every 5 minutes.
   */
  reapSources(): Array<ReapSource<never>> {
    const stuckMs = this.options.stuckMs ?? 15 * 60_000
    const sources: Array<ReapSource<string>> = [
      {
        kind: 'testMachines ttl',
        due: (now): string[] =>
          (
            this.db
              .prepare(
                "SELECT id FROM test_machines WHERE expires_at<=? AND state IN ('creating','initializing','ready','init-failed')",
              )
              .all(now) as Array<{ id: string }>
          ).map((row) => row.id),
        reap: async (id): Promise<void> => {
          await this.destroy(masterActor('reaper ttl'), id, 'ttl')
        },
      },
      {
        kind: 'testMachines stuck',
        // Past the window since it was asked for and since the provider
        // answered, and past its ready deadline with a grace, so a
        // replacement always comes first; never while the provider is
        // still making it.
        due: (now): string[] => {
          // One query for every creating id, not one per tracked machine.
          const live = new Set(
            this.stopped
              ? []
              : (
                  this.db
                    .prepare(
                      "SELECT id FROM test_machines WHERE state='creating'",
                    )
                    .all() as Array<{ id: string }>
                ).map((row) => row.id),
          )
          for (const id of new Set([
            ...this.madeAt.keys(),
            ...this.readySince.keys(),
            ...this.bootUnknown,
            ...this.discarded.keys(),
          ]))
            if (!live.has(id)) {
              this.madeAt.delete(id)
              this.readySince.delete(id)
              this.bootUnknown.delete(id)
              this.discarded.delete(id)
            }
          return (
            this.db
              .prepare(
                "SELECT id,request FROM test_machines WHERE state='creating' AND created_at<=?",
              )
              .all(now - stuckMs) as Array<Pick<MachineRow, 'id' | 'request'>>
          )
            .filter((row) => {
              if (this.making.has(row.id)) return false
              // A try that began in time is waited for; one that hangs is not.
              const attaching = this.attaching.get(row.id)
              if (attaching != null && attaching + ATTACH_TRY_MS > now)
                return false
              if ((this.madeAt.get(row.id) ?? 0) > now - stuckMs) return false
              const deadline = this.readyDeadline(row)
              return deadline == null || deadline + READY_GRACE_MS <= now
            })
            .map((row) => row.id)
        },
        reap: async (id): Promise<void> => {
          await this.destroy(
            masterActor('reaper stuck'),
            id,
            `stuck: ${this.lastFailure.get(id) ?? 'the machine never answered over SSH'}`,
          )
        },
      },
      {
        kind: 'testMachines teardown',
        due: (): string[] =>
          (
            this.db
              .prepare("SELECT id FROM test_machines WHERE state='destroying'")
              .all() as Array<{ id: string }>
          )
            .map((row) => row.id)
            .filter((id) => !this.destroys.has(id)),
        reap: async (id): Promise<void> => {
          const teardown = this.teardown(id)
          this.destroys.set(id, teardown)
          try {
            await teardown
          } finally {
            this.destroys.delete(id)
          }
        },
      },
    ]
    const orphans: ReapSource<{
      provider: MachineProvider
      id: string
      name: string
    }> = {
      kind: 'testMachines orphan',
      due: async () => {
        const now = this.now()
        if (
          this.orphansListedAt != null &&
          now - this.orphansListedAt < ORPHAN_LIST_MS
        )
          return []
        // An account no row has used for a day is listed only hourly: an
        // orphan there (a master restored from an older backup, a destroy
        // the provider reported but never did) is still found, while the
        // accounts in use are listed every 5 minutes.
        this.orphansSweptAt ??= now
        const sweep = now - this.orphansSweptAt >= ORPHAN_SWEEP_MS
        if (sweep) this.orphansSweptAt = now
        const named = (
          (sweep
            ? this.db
                .prepare(
                  'SELECT DISTINCT account FROM test_machines WHERE account IS NOT NULL',
                )
                .all()
            : this.db
                .prepare(
                  "SELECT DISTINCT account FROM test_machines WHERE account IS NOT NULL AND (state<>'destroyed' OR destroyed_at>?)",
                )
                .all(now - 24 * 3_600_000)) as Array<{ account: string }>
        ).map((row) => row.account)
        const providers = this.options.providers
          .all()
          .filter(
            (provider) =>
              provider.account != null && named.includes(provider.account),
          )
        if (providers.length > 0) this.orphansListedAt = now
        const tag = `mason-tm-${this.options.masterId}`
        const found = new Map<
          string,
          {
            provider: MachineProvider
            account: string
            id: string
            name: string
          }
        >()
        // An account that does not answer (a VM host that is away) is
        // left out of this pass, as one not due is, so the others are
        // still reaped. When none answers, the reaper logs why.
        const listed = new Set<string>()
        let failure: unknown
        for (const provider of providers) {
          let machines
          try {
            machines = await provider.list(tag)
          } catch (error) {
            failure ??= error
            continue
          }
          listed.add(provider.account!)
          for (const machine of machines) {
            const row = this.row(machine.name)
            // A droplet named for a live, held or destroying machine is
            // that machine's, unless the machine already has another: a
            // second droplet made by a create whose answer was lost and
            // that the adoption listing missed is an orphan.
            if (
              row != null &&
              (isLive(row.state) ||
                isHeld(row.state) ||
                row.state === 'destroying') &&
              (row.provider_id == null || row.provider_id === machine.id)
            )
              continue
            found.set(`${provider.account} ${machine.id}`, {
              provider,
              account: provider.account!,
              id: machine.id,
              name: machine.name,
            })
          }
        }
        if (listed.size === 0 && failure != null) throw failure
        const due = [...found.entries()]
          .filter(([key]) => this.previousOrphans.has(key))
          .map(([, item]) => item)
        // An account this pass did not list keeps what its last listing
        // found, so an hourly account's orphan is reaped at its next sweep.
        const kept = [...this.previousOrphans].filter(
          ([, account]) => !listed.has(account),
        )
        this.previousOrphans = new Map([
          ...kept,
          ...[...found].map(([key, item]): [string, string] => [
            key,
            item.account,
          ]),
        ])
        return due
      },
      reap: async (item): Promise<void> => {
        await item.provider.destroy(item.id)
        this.options.database.audit(
          masterActor('reaper orphan'),
          'testMachine.destroy',
          item.name,
        )
        this.log(
          `Destroyed orphan test machine ${item.name} (${providerLabel(item.provider)} ${item.id})`,
        )
      },
    }
    return [...sources, orphans] as unknown as Array<ReapSource<never>>
  }

  /**
   * Holds a `ready` or `init-failed` machine in `snapshotting` or
   * `restoring`: one conditional write, then `held` (the relay ends its
   * sessions) and its onward connection closed. Answers the state it held
   * the machine from; any other state is 409.
   */
  hold(id: string, state: 'snapshotting' | 'restoring'): TestMachineState {
    const prior = this.holdState(id, state)
    this.held(id)
    return prior
  }

  /**
   * `hold`'s write alone, for a caller that runs it inside a transaction
   * and calls `held` once that commits.
   */
  holdState(id: string, state: 'snapshotting' | 'restoring'): TestMachineState {
    const prior = this.row(id)?.state
    const changed = this.db
      .prepare(
        "UPDATE test_machines SET state=? WHERE id=? AND state IN ('ready','init-failed')",
      )
      .run(state, id)
    if (Number(changed.changes) === 0)
      throw new Conflict(
        `Test machine ${id} is ${this.row(id)?.state ?? 'unknown'}`,
      )
    return prior!
  }

  /** After a hold: `held` (the relay ends the machine's sessions) and its onward connection closed. */
  held(id: string): void {
    this.emit('held', id)
    this.options.onward.close(id)
  }

  /** Waits `ms`, waking early when `signal` aborts or the machines stop. */
  private async pause(ms: number, signal?: AbortSignal): Promise<void> {
    if (this.stopped) return
    await pause(ms, { signal, sleep: async (wait) => await this.sleep(wait) })
  }

  /**
   * Ends a hold: with `waitSsh`, once the machine answers SSH against its
   * pinned host key (every `retryMs`, for up to 15 minutes), `prior` is
   * written back, only while the machine is still held, so one destroyed
   * meanwhile stays destroyed. SSH never answering writes `init-failed`
   * with `reason`. An abort (or the machines stopping) writes nothing, and
   * the machine stays held for the next start's recovery. A state write
   * never touches `reason`, except for `unreachable`, whose write commits
   * in one transaction with `onUnreachable` (the caller's own record of
   * the outcome), so no crash can leave one without the other.
   */
  async resume(
    id: string,
    prior: TestMachineState,
    options: {
      waitSsh: boolean
      signal?: AbortSignal
      reason?: string
      onUnreachable?: () => void
    },
  ): Promise<ResumeOutcome> {
    const write = (state: TestMachineState, reason?: string): boolean =>
      this.options.database.transaction((): boolean => {
        const held = this.row(id)?.state
        if (held == null || !isHeld(held)) return false
        const changed =
          reason == null
            ? this.db
                .prepare(
                  'UPDATE test_machines SET state=? WHERE id=? AND state=?',
                )
                .run(state, id, held)
            : this.db
                .prepare(
                  'UPDATE test_machines SET state=?, reason=? WHERE id=? AND state=?',
                )
                .run(state, reason, id, held)
        if (Number(changed.changes) === 0) return false
        if (reason != null) options.onUnreachable?.()
        return true
      })
    const stopped = (): boolean =>
      this.stopped || options.signal?.aborted === true
    if (!options.waitSsh) return write(prior) ? 'resumed' : 'gone'
    const retryMs = this.options.retryMs ?? 5000
    const deadline = this.now() + (this.options.resumeMs ?? 15 * 60_000)
    for (;;) {
      if (stopped()) return 'stopped'
      const row = this.row(id)
      if (row == null || !isHeld(row.state)) return 'gone'
      // An abort ends a handshake the machine never answers.
      const giveUp = (): void => this.options.onward.close(id)
      options.signal?.addEventListener('abort', giveUp, { once: true })
      try {
        await this.options.onward.use(this.target(row), async () => {})
        if (stopped()) return 'stopped'
        return write(prior) ? 'resumed' : 'gone'
      } catch (error) {
        if (stopped()) return 'stopped'
        this.lastFailure.set(id, (error as Error).message)
      } finally {
        options.signal?.removeEventListener('abort', giveUp)
      }
      if (this.now() >= deadline)
        return write(
          'init-failed',
          options.reason ?? 'The machine did not answer SSH',
        )
          ? 'unreachable'
          : 'gone'
      await this.pause(retryMs, options.signal)
    }
  }

  /**
   * Runs one command as root on a live machine's onward connection, with
   * stdin, an output cap and a time limit; `gave-up` once `giveUpMs` has
   * passed or `signal` aborted. Ending it closes only its own channel: the
   * connection is shared, and its other users keep it. Throws when the
   * machine cannot be reached.
   */
  async run(
    id: string,
    command: string,
    options: RunOptions,
  ): Promise<RunOutcome | 'gave-up'> {
    const { signal } = options
    const stop = new AbortController()
    const ended = new Promise<'gave-up'>((resolve) => {
      stop.signal.addEventListener('abort', () => resolve('gave-up'), {
        once: true,
      })
    })
    const giveUp = (): void => stop.abort()
    const timer = setTimeout(giveUp, options.giveUpMs)
    if (signal?.aborted === true) giveUp()
    signal?.addEventListener('abort', giveUp, { once: true })
    const body = async (client: SshClient): Promise<RunOutcome | 'gave-up'> => {
      if (stop.signal.aborted) return 'gave-up'
      const first = await Promise.race([
        this.collect(client, command, options.input, options, stop.signal),
        ended,
      ])
      if (first === 'gave-up') return first
      const next = options.next?.(first)
      if (next == null) return first
      return await Promise.race([
        this.collect(client, next.command, next.input, options, stop.signal),
        ended,
      ])
    }
    try {
      const ran =
        options.as === 'session'
          ? this.connect(id, body)
          : this.inBackground(id, body)
      ran.catch(() => undefined)
      return await Promise.race([ran, ended])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', giveUp)
    }
  }

  /**
   * Reaches a machine for the master's own work, on a connection apart from
   * the sessions': one that shows another host key is an error here, as in
   * `resume`, never destroyed. After a command that ended the connection is
   * kept for the next time.
   */
  private async inBackground(
    id: string,
    body: (client: SshClient) => Promise<RunOutcome | 'gave-up'>,
  ): Promise<RunOutcome | 'gave-up'> {
    const row = this.db
      .prepare(`SELECT ${REACH_COLUMNS} FROM test_machines WHERE id=?`)
      .get(id) as ReachRow | undefined
    if (row == null || (row.state !== 'ready' && row.state !== 'init-failed'))
      throw new Error(`machine ${id} is not ready`)
    return await this.options.onward.use(
      this.target(row),
      body,
      (ran) => ran !== 'gave-up' && ran.exit != null,
    )
  }

  /** `exec`, with its output kept up to the cap, or dropped. */
  private async collect(
    client: SshClient,
    command: string,
    input: string | undefined,
    options: Pick<RunOptions, 'maxBytes' | 'discard' | 'timeoutMs'>,
    signal: AbortSignal,
  ): Promise<RunOutcome> {
    const kept = { stdout: '', stderr: '' }
    const bytes = { stdout: 0, stderr: 0 }
    const over = new AbortController()
    const ran = await this.exec(
      client,
      command,
      input,
      options.discard === true
        ? undefined
        : (text, from): void => {
            bytes[from] += Buffer.byteLength(text, 'utf8')
            if (bytes[from] > (options.maxBytes ?? Infinity)) over.abort()
            else kept[from] += text
          },
      options.timeoutMs,
      AbortSignal.any([signal, over.signal]),
    )
    return {
      ...(ran.exit == null ? {} : { exit: ran.exit }),
      timedOut: ran.timedOut,
      overflowed: over.signal.aborted,
      ...kept,
    }
  }

  /**
   * Runs `sync` as root on a live machine before a snapshot. A failing
   * `sync` is logged and answers false. It is killed after 60 s, and its
   * wait ends at 80 s (the onward handshake's 20 s and the 60 s) or when
   * `signal` aborts, whatever the channel or the peer does then; giving up
   * leaves the shared onward connection and its relay sessions open.
   */
  async sync(
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<boolean> {
    const timeoutMs = this.options.syncTimeoutMs ?? 60_000
    const giveUpMs = this.options.syncGiveUpMs ?? 80_000
    const { signal } = options
    try {
      const outcome = await this.run(id, 'sync', {
        as: 'session',
        // Root's shell may print any amount as it starts, before `sync` runs.
        discard: true,
        timeoutMs,
        giveUpMs,
        ...(signal == null ? {} : { signal }),
      })
      if (outcome === 'gave-up') {
        if (signal?.aborted !== true)
          this.log(`sync on ${id} gave up after ${giveUpMs / 1000} s`)
        return false
      }
      if (outcome.timedOut) {
        this.log(`sync on ${id} timed out after ${timeoutMs / 1000} s`)
        return false
      }
      if (outcome.exit !== 0) {
        this.log(
          `sync on ${id} failed: ${outcome.exit == null ? 'no exit status' : `exit ${outcome.exit}`}`,
        )
        return false
      }
      return true
    } catch (error) {
      this.log(`sync on ${id} failed: ${(error as Error).message}`)
      return false
    }
  }

  /**
   * After a restart: a machine the provider was already making goes on
   * being brought up; one with no droplet recorded is destroyed, with any
   * droplet named with its id its unanswered create made; one whose provider is
   * gone is left to be destroyed by hand; a script that was running is
   * lost, so its machine is init-failed.
   */
  start(): void {
    const rows = this.db
      .prepare(
        "SELECT * FROM test_machines WHERE state IN ('creating','initializing')",
      )
      .all() as unknown as MachineRow[]
    for (const row of rows) {
      if (row.state === 'initializing') {
        this.db
          .prepare(
            "UPDATE test_machines SET state='init-failed', reason=? WHERE id=? AND state='initializing'",
          )
          .run('the master restarted while the init script ran', row.id)
        continue
      }
      const provider = this.providerOf(row)
      if (row.provider_id == null || provider == null) {
        // The create may have been made with its answer lost: the teardown looks.
        if (row.provider_id == null) this.unanswered.add(row.id)
        this.track(
          this.destroy(
            masterActor('master create-failed'),
            row.id,
            row.provider_id == null
              ? 'create-failed: the master restarted before the provider made the machine'
              : `create-failed: the provider ${providerLabel({ name: row.provider, ...(row.account == null ? {} : { account: row.account }) })} is gone; destroy ${row.provider_id} by hand`,
          ).then(() => undefined),
        )
        continue
      }
      // The provider answered before the restart, at a time not kept: the
      // stuck window runs from now, so a machine whose create took longer
      // than the window (an image pull) is not reaped while it boots.
      this.madeAt.set(row.id, this.now())
      // A running machine's attempt gets a full ready window from now; it
      // is not replaced past it, since nothing stored rebuilds its droplet.
      if (hostOf(row.account) != null) this.bootUnknown.add(row.id)
      else if (row.address != null || row.reach === 'outbound')
        this.readySince.set(row.id, this.now())
      this.track(this.bringUp(row.id, provider))
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.flushOutput()
    for (const wake of [...this.sleepers]) wake()
    for (const wake of [...this.backoffs.values()]) wake()
    for (const wake of [...this.probeWaits.values()]) wake()
    this.options.onward.closeAll()
    await Promise.all([...this.tasks])
  }
}
