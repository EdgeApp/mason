import { createHash, X509Certificate } from 'node:crypto'
import type {
  DeviceCommandRecord,
  SshSessionRecord,
} from '../../shared/api/logs.js'
import {
  asProvisionedCluster,
  type ClusterHealth,
  type OpenSearchCheckResult,
  type OpenSearchStatus,
  type ProvisionedCluster,
  type ShippingOutcome,
  type SwitchStatus,
} from '../../shared/api/logShipping.js'
import { withoutTypedText } from '../../shared/typedText.js'
import { allow } from '../permissions.js'
import { localOperator, type Actor } from '../roles.js'
import type { SettingsArea, SettingValue } from '../settings.js'
import { LOCAL_RETENTION_DAYS, type LogFlags, type LogHost } from './host.js'
import {
  checkOpenSearchUrl,
  OpenSearchClient,
  OpenSearchError,
  type OpenSearchClientOptions,
  type OpenSearchConnection,
} from './openSearch/client.js'
import {
  checkIndexPrefix,
  DEFAULT_INDEX_PREFIX,
  installIndices,
} from './openSearch/indices.js'
import {
  OpenSearchLogStore,
  OpenSearchSystemSource,
  type OpenSearchStoreOptions,
} from './openSearch/openSearchStore.js'
import { Provisioner, type ProvisionerOptions } from './openSearch/provision.js'
import { QueueBound } from './queueBound.js'
import type { OutboxRow } from './types.js'

// The `logShipping` settings area and the switch between the local store and
// OpenSearch: install the templates and the policy, copy the local store's
// last 30 days, swap the store and the system-log source, turn system-line
// shipping on, empty the local tables; and back.

const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
/** The `log_meta` key of the switch's progress. */
export const SWITCH_META = 'switch'
/** Only LogShipping.saveProvisioned carries it: no JSON body can. */
const PROVISIONER = Symbol('logShipping.provisioner')

/** The area's value before anything is stored. */
export const logShippingDefaults = {
  store: 'local' as const,
  indexPrefix: DEFAULT_INDEX_PREFIX,
  retentionDays: 30,
  tailMb: 4,
  queueMb: 1024,
}

/** The stored value, defaults filled in. */
export interface StoredShipping {
  store: 'local' | 'opensearch'
  url?: string
  username?: string
  password?: string
  caCertificate?: string
  indexPrefix: string
  retentionDays: number
  tailMb: number
  queueMb: number
  provisioned?: ProvisionedCluster
  endpoints?: { digitalocean?: string; publicAddressUrl?: string }
}

/** Reads a stored value; what is missing is the default. */
export function storedShipping(
  value: SettingValue | undefined,
): StoredShipping {
  return { ...logShippingDefaults, ...(value ?? {}) } as StoredShipping
}

const FIELDS = new Set([
  'store',
  'url',
  'username',
  'password',
  'caCertificate',
  'indexPrefix',
  'retentionDays',
  'tailMb',
  'queueMb',
  'provisioned',
  'endpoints',
])

const wholeNumber =
  (name: string, min: number, max: number) =>
  (value: unknown): number => {
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < min ||
      value > max
    )
      throw new Error(`${name} is a whole number from ${min} to ${max}`)
    return value
  }

const asUsername = (value: unknown): string => {
  if (
    typeof value !== 'string' ||
    value === '' ||
    value.length > 256 ||
    value.includes(':')
  )
    throw new Error('username is 1 to 256 characters with no colon')
  return value
}

const asPassword = (value: unknown): string => {
  if (typeof value !== 'string' || value === '' || value.length > 1024)
    throw new Error(
      'password is a string of 1 to 1024 characters, or {keep: true}',
    )
  return value
}

const asCaCertificate = (value: unknown): string => {
  if (typeof value !== 'string' || value.length > 16 * 1024)
    throw new Error('caCertificate is a PEM certificate of at most 16 KiB')
  try {
    new X509Certificate(value)
  } catch {
    throw new Error('caCertificate is not a PEM certificate')
  }
  // Trimmed, so the same certificate compares equal however it was sent.
  return value.trim()
}

const asEndpoint = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !/^https?:\/\/[^\s]+$/.test(value))
    throw new Error(`endpoints.${name} is an http(s) URL`)
  return value.replace(/\/$/, '')
}

/** A connection failure as the caller reads it. */
export function connectionMessage(error: unknown): string {
  if (error instanceof OpenSearchError) {
    if (error.kind === 'auth') return 'OpenSearch refused the credentials'
    if (error.kind === 'refused') return error.message
    return `OpenSearch is unreachable: ${error.message}`
  }
  return (error as Error).message
}

/**
 * Refuses to reuse the stored password with another URL or username: it is
 * write-only, and would otherwise reach whatever host a caller names.
 */
function keptFor(
  url: string | undefined,
  username: string | undefined,
  stored: StoredShipping,
): void {
  if (url != null && url !== stored.url)
    throw new Error('Enter the password for the new URL')
  if (username != null && username !== stored.username)
    throw new Error('Enter the password for the new username')
}

/** Tries a connection: its version, health and ISM. */
export async function checkConnection(
  connection: OpenSearchConnection,
  options: OpenSearchClientOptions = {},
): Promise<OpenSearchCheckResult> {
  let client: OpenSearchClient
  try {
    client = new OpenSearchClient(connection, options)
  } catch (error) {
    throw new Error(connectionMessage(error))
  }
  try {
    const info = await client.info()
    const health = await client.health()
    const ism = await client.ismAvailable()
    return {
      ok: true,
      version: info.version,
      clusterName: health.clusterName,
      health: health.status,
      ism,
    }
  } catch (error) {
    throw new Error(connectionMessage(error))
  } finally {
    await client.destroy()
  }
}

/** Reads `GET /` with a connection; refuses with the caller's message. */
async function verifyConnection(
  connection: OpenSearchConnection,
  options: OpenSearchClientOptions,
): Promise<void> {
  let client: OpenSearchClient
  try {
    client = new OpenSearchClient(connection, options)
  } catch (error) {
    throw new Error(connectionMessage(error))
  }
  try {
    await client.info()
  } catch (error) {
    throw new Error(connectionMessage(error))
  } finally {
    await client.destroy()
  }
}

/** The fields that name the connection `validate` tries. */
const CONNECTION_FIELDS = [
  'store',
  'url',
  'username',
  'password',
  'caCertificate',
  'indexPrefix',
]

/** What a validated value was built from: the stored value then, and the fields given. */
export interface ShippingBase {
  previous: SettingValue | undefined
  given: string[]
}

/**
 * While a cluster Mason is creating waits to come online, the connection is
 * the one it saves then: connecting another cluster by hand is refused (an
 * administrator deletes the cluster first), and the cluster's own save does
 * not replace a cluster the logs are already kept in. A create is not
 * recorded over a cluster the logs are kept in, either, also one connected
 * by hand while the create was made.
 */
function refuseWhileCreating(
  store: StoredShipping['store'],
  url: string | undefined,
  provisioned: StoredShipping['provisioned'],
  stored: StoredShipping,
  provisioner: boolean,
): void {
  if (
    provisioner &&
    provisioned?.state === 'creating' &&
    stored.store === 'opensearch'
  )
    throw new Error(
      `Disconnect first: the logs are kept in OpenSearch at ${stored.url}`,
    )
  const cluster = stored.provisioned
  if (cluster?.state !== 'creating' || store !== 'opensearch') return
  if (stored.store === 'opensearch' && url === stored.url) return
  if (!provisioner)
    throw new Error(
      `${cluster.name} is being created on DigitalOcean and is connected once it is online: delete it (Delete cluster) to connect another cluster`,
    )
  if (stored.store === 'opensearch')
    throw new Error(
      `The logs are kept in OpenSearch at ${stored.url}: ${cluster.name} is not connected over it`,
    )
}

/**
 * Rebases a validated value onto the value stored when it is written (the
 * area's `check`): a field it left out that changed meanwhile takes the new
 * value; a field it set that changed meanwhile, or any connection field
 * once it set one (its connection was tried against the old one), refuses
 * the write, and so does a hand connection once a create began meanwhile.
 */
export function rebaseShipping(
  value: SettingValue,
  base: ShippingBase,
  current: SettingValue | undefined,
): void {
  const before = storedShipping(base.previous) as unknown as SettingValue
  const now = storedShipping(current) as unknown as SettingValue
  const given = new Set(base.given)
  const connection = CONNECTION_FIELDS.some((field) => given.has(field))
  for (const field of FIELDS) {
    if (JSON.stringify(before[field]) === JSON.stringify(now[field])) continue
    if (given.has(field) || (connection && CONNECTION_FIELDS.includes(field)))
      throw new Error(
        'The log shipping settings changed while this change was checked: reload them and try again',
      )
    if (now[field] === undefined) delete value[field]
    else value[field] = now[field]
  }
  const after = storedShipping(value)
  refuseWhileCreating(
    after.store,
    after.url,
    after.provisioned,
    storedShipping(current),
    given.has('provisioned'),
  )
}

export interface ValidateOptions {
  testEndpoints: boolean
  client?: OpenSearchClientOptions
}

/**
 * Builds the new value from the stored one and the given fields: a field
 * left out keeps what is stored, `null` clears it (the defaulted fields back
 * to their defaults). The whole result is checked, and a new or changed
 * OpenSearch connection is tried with `GET /`.
 */
export async function validateShipping(
  input: unknown,
  previous: SettingValue | undefined,
  options: ValidateOptions,
): Promise<SettingValue> {
  if (input == null || typeof input !== 'object' || Array.isArray(input))
    throw new Error('logShipping is an object')
  const body = input as Record<string | symbol, unknown>
  for (const key of Object.keys(body))
    if (!FIELDS.has(key)) throw new Error(`logShipping has no field ${key}`)
  const prev = storedShipping(previous)
  const given = (name: string): unknown => body[name]
  const keep = <T>(
    name: keyof StoredShipping,
    check: (value: unknown) => T,
  ): T | undefined => {
    const value = given(name)
    if (value === undefined) return prev[name] as T | undefined
    if (value === null) return undefined
    return check(value)
  }
  const defaulted = <T>(
    name: keyof typeof logShippingDefaults,
    check: (value: unknown) => T,
  ): T => {
    const value = given(name)
    if (value === undefined) return prev[name] as T
    if (value === null) return logShippingDefaults[name] as T
    return check(value)
  }
  const store = defaulted('store', (value) => {
    if (value !== 'local' && value !== 'opensearch')
      throw new Error('store is local or opensearch')
    return value
  })
  const url = keep('url', (value) => {
    if (typeof value !== 'string') throw new Error('url is a string')
    try {
      return checkOpenSearchUrl(value, options.testEndpoints).origin
    } catch (error) {
      throw new Error(connectionMessage(error))
    }
  })
  const username = keep('username', asUsername)
  const passwordInput = given('password')
  let password: string | undefined
  if (passwordInput === undefined) password = prev.password
  else if (passwordInput === null) password = undefined
  else if (
    typeof passwordInput === 'object' &&
    (passwordInput as { keep?: unknown }).keep === true
  ) {
    if (prev.password == null) throw new Error('No stored password to keep')
    password = prev.password
  } else password = asPassword(passwordInput)
  // The stored password goes only to the cluster and user it was given for.
  if (
    password != null &&
    password === prev.password &&
    (passwordInput === undefined || typeof passwordInput === 'object')
  )
    keptFor(url, username, prev)
  const caInput = given('caCertificate')
  const caCertificate =
    caInput === '' ? undefined : keep('caCertificate', asCaCertificate)
  const indexPrefix = defaulted('indexPrefix', (value) => {
    if (typeof value !== 'string') throw new Error('indexPrefix is a string')
    return checkIndexPrefix(value)
  })
  const retentionDays = defaulted(
    'retentionDays',
    wholeNumber('retentionDays', 30, 365),
  )
  const tailMb = defaulted('tailMb', wholeNumber('tailMb', 1, 64))
  const queueMb = defaulted('queueMb', wholeNumber('queueMb', 64, 65536))
  let provisioned = prev.provisioned
  if ('provisioned' in body) {
    if (body[PROVISIONER] !== true)
      throw new Error('provisioned is set by Create on DigitalOcean')
    provisioned =
      body.provisioned === null
        ? undefined
        : asProvisionedCluster(body.provisioned)
  }
  const endpoints = keep('endpoints', (value) => {
    if (!options.testEndpoints)
      throw new Error(
        'OpenSearch test endpoints can only be set on a master started with --test-endpoints',
      )
    if (typeof value !== 'object' || Array.isArray(value))
      throw new Error('endpoints is an object')
    const raw = value as Record<string, unknown>
    for (const key of Object.keys(raw))
      if (key !== 'digitalocean' && key !== 'publicAddressUrl')
        throw new Error(`endpoints has no field ${key}`)
    return {
      ...(raw.digitalocean == null
        ? {}
        : { digitalocean: asEndpoint(raw.digitalocean, 'digitalocean') }),
      ...(raw.publicAddressUrl == null
        ? {}
        : {
            publicAddressUrl: asEndpoint(
              raw.publicAddressUrl,
              'publicAddressUrl',
            ),
          }),
    }
  })
  refuseWhileCreating(store, url, provisioned, prev, body[PROVISIONER] === true)
  if (
    store === 'opensearch' &&
    (url == null || username == null || password == null)
  )
    throw new Error(
      'Connecting OpenSearch needs a URL, a username and a password',
    )
  if (
    store === 'opensearch' &&
    (prev.store !== 'opensearch' ||
      url !== prev.url ||
      username !== prev.username ||
      password !== prev.password ||
      caCertificate !== prev.caCertificate ||
      indexPrefix !== prev.indexPrefix)
  )
    await verifyConnection(
      {
        url: url!,
        username: username!,
        password: password!,
        ...(caCertificate == null ? {} : { caCertificate }),
      },
      { ...options.client, allowHttp: options.testEndpoints },
    )
  const out: SettingValue = { store }
  if (url != null) out.url = url
  if (username != null) out.username = username
  if (password != null) out.password = password
  if (caCertificate != null) out.caCertificate = caCertificate
  out.indexPrefix = indexPrefix
  out.retentionDays = retentionDays
  out.tailMb = tailMb
  out.queueMb = queueMb
  if (provisioned != null) out.provisioned = provisioned
  if (endpoints != null) out.endpoints = endpoints
  return out
}

/** The clock's timers; unref'd real ones by default. */
export interface ShippingTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

const realTimers: ShippingTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  setInterval: (fn, ms) => setInterval(fn, ms).unref(),
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
}

export interface LogShippingOptions {
  host: LogHost
  /** The stored `logShipping` value. */
  setting: () => SettingValue | undefined
  /** `Settings.set` on the `logShipping` area, for saveProvisioned. */
  save?: (actor: Actor, input: unknown) => Promise<unknown>
  audit?: (actor: Actor, action: string, target: string) => void
  /** The master runs with `--test-endpoints`: `http://` clusters and `endpoints` are allowed. */
  testEndpoints?: boolean
  /** The master's own process: its local tail (and, at J2, its own SystemLogCapture). */
  onLogConfigure?: (flags: LogFlags) => void
  log?: (line: string) => void
  now?: () => number
  timers?: ShippingTimers
  client?: OpenSearchClientOptions
  /** Each saved step of a switch. */
  onSwitch?: (status: SwitchStatus) => void
  /** Records per copy page; 1000. */
  pageSize?: number
  /** Create on DigitalOcean: the cloud accounts, the master's id; fakes and timings in tests. */
  provision?: Partial<
    Pick<
      ProvisionerOptions,
      'account' | 'masterId' | 'fetch' | 'pollMs' | 'waitLimitMs' | 'timers'
    >
  >
}

/** The switch's progress, kept in the host's meta (P7's log_meta). */
interface SwitchRecord extends SwitchStatus {
  target: { url: string; username: string; prefix: string }
  /** The copy reads records from this time on, ms. */
  since: number
  /** Where the copy stands: the stream, and the next page's cursor. */
  cursor?: { stream: 'device_command' | 'ssh_session'; before?: string }
}

/** The OpenSearch store, which reports each write's outcome. */
class ShippedStore extends OpenSearchLogStore {
  constructor(
    options: OpenSearchStoreOptions,
    private readonly outcome: (ok: boolean, error?: string) => void,
  ) {
    super(options)
  }

  override async write(rows: OutboxRow[]): Promise<void> {
    try {
      await super.write(rows)
    } catch (error) {
      this.outcome(false, (error as Error).message)
      throw error
    }
    this.outcome(true)
  }
}

/** One cluster and prefix Mason connects to, with the credentials in use. */
interface Target {
  /** The cluster and prefix: a change is a new switch. */
  key: string
  /** The credentials: a change rebuilds the connection in place. */
  credentials: string
  url: string
  username: string
  prefix: string
  client: OpenSearchClient
  store: ShippedStore
  source: OpenSearchSystemSource
}

interface SwitchRun {
  record: SwitchRecord
  actor: Actor
  cancelled: boolean
  /** The copy holds the host's drain, until the swap resumes it. */
  paused?: boolean
  /** Cancelled by a caller that leaves the drain to this run to resume. */
  release?: boolean
  timer?: unknown
  wake?: () => void
  done: Promise<void>
}

const keyOf = (value: StoredShipping): string =>
  JSON.stringify([value.url, value.username, value.indexPrefix])
const credentialsOf = (value: StoredShipping): string =>
  createHash('sha256')
    .update(JSON.stringify([value.password, value.caCertificate ?? '']))
    .digest('hex')

function statusOf(record: SwitchRecord): SwitchStatus {
  return {
    to: record.to,
    phase: record.phase,
    copied: record.copied,
    total: record.total,
    startedAt: record.startedAt,
    ...(record.error == null ? {} : { error: record.error }),
  }
}

/** A stored command record as the copy sends it, in this version's form. */
const commandRow = (record: DeviceCommandRecord): OutboxRow => ({
  seq: 0,
  stream: 'device_command',
  id: record.id,
  at: Date.parse(record.at),
  data: JSON.stringify(withoutTypedText(record)),
})
const sessionRow = (record: SshSessionRecord): OutboxRow => ({
  seq: 0,
  stream: 'ssh_session',
  id: record.id,
  at: Date.parse(record.start),
  data: JSON.stringify(record),
})

/** How long failed writes or probes run before the master's notice names them. */
export const UNREACHABLE_NOTICE_MS = 5 * MINUTE_MS
/** The health probe's interval while OpenSearch is the store. */
export const PROBE_MS = MINUTE_MS

/**
 * Where the master keeps its log records: the local store, or OpenSearch
 * after a switch. It drives a LogHost (P7's LogService at J2).
 */
export class LogShipping {
  readonly host: LogHost
  /** The master queue's bound. */
  readonly bound: QueueBound
  /** Create on DigitalOcean and Delete cluster. */
  readonly provisioner: Provisioner
  /** The cluster and prefix saved last: the one in use, or one being switched to. */
  private target: Target | undefined
  /**
   * The target whose store and source the host uses, from its swap until
   * the next swap or a disconnect: the previous one while a switch to
   * `target` is under way.
   */
  private active: Target | undefined
  private run: SwitchRun | undefined
  private probe: unknown
  private lastWrite: ShippingOutcome | undefined
  private lastProbe: ShippingOutcome | undefined
  private failingSince: number | undefined
  private cluster:
    | {
        version?: string
        clusterName?: string
        health?: ClusterHealth
        ism?: boolean
      }
    | undefined
  private retention: { mode: 'ism' | 'master'; message?: string } = {
    mode: 'master',
  }
  /** The retention the installed policy was made for. */
  private installedRetention: number | undefined
  private flags: LogFlags | undefined
  /** Why the saved connection could not be built (a notice), if it could not. */
  private unusable: string | undefined
  /** Rejected rows of stores already closed. */
  private rejectedBefore = 0
  private chain: Promise<void> = Promise.resolve()
  private started = false
  private stopped = false
  /** The actor behind each validated value, for the audit of what it starts. */
  private readonly actors = new WeakMap<object, Actor>()
  /** What each validated value was built from, for the area's check. */
  private readonly bases = new WeakMap<object, ShippingBase>()
  private readonly timers: ShippingTimers
  private readonly now: () => number
  private readonly log: (line: string) => void

  constructor(private readonly options: LogShippingOptions) {
    this.host = options.host
    this.timers = options.timers ?? realTimers
    this.now = options.now ?? Date.now
    this.log = options.log ?? ((line): void => console.log(line))
    this.bound = new QueueBound({
      queue: (): { rows: number; bytes: number } => this.host.queue(),
      queueMb: (): number => this.value().queueMb,
    })
    this.provisioner = new Provisioner({
      account: (): undefined => undefined,
      masterId: (): string => 'master00',
      ...options.provision,
      setting: (): StoredShipping => this.value(),
      save: async (actor, provisioned, fields): Promise<unknown> =>
        await this.saveProvisioned(actor, provisioned, fields),
      testEndpoints: options.testEndpoints === true,
      ...(options.audit == null ? {} : { audit: options.audit }),
      log: this.log,
      now: this.now,
      ...(options.client == null ? {} : { client: options.client }),
    })
  }

  /** The `logShipping` settings area: administrators write it, managers read it. */
  area(): SettingsArea {
    return {
      permission: 'signIn.change',
      secrets: ['password'],
      defaults: { ...logShippingDefaults },
      validate: async (input, previous, context): Promise<SettingValue> => {
        const value = await validateShipping(input, previous, {
          testEndpoints: this.options.testEndpoints === true,
          ...(this.options.client == null
            ? {}
            : { client: this.options.client }),
        })
        this.actors.set(value, context.actor)
        this.bases.set(value, {
          previous,
          given: Object.keys(input as object),
        })
        return value
      },
      // validate awaits the cluster: what was stored meanwhile (the
      // Provisioner's saves, another administrator's) is not overwritten.
      check: (value, current): void => {
        const base = this.bases.get(value)
        if (base != null) rebaseShipping(value, base, current)
      },
      changed: (value): void => {
        void this.apply(value, this.actors.get(value) ?? localOperator)
      },
    }
  }

  /**
   * Writes `provisioned` (an object, or `null` to clear it) with other
   * fields, through `Settings.set`: audited and backed up like any write.
   */
  async saveProvisioned(
    actor: Actor,
    provisioned: ProvisionedCluster | null,
    fields: Record<string, unknown> = {},
  ): Promise<unknown> {
    if (this.options.save == null)
      throw new Error('This LogShipping cannot save settings')
    return await this.options.save(actor, {
      ...fields,
      provisioned,
      [PROVISIONER]: true,
    })
  }

  private value(): StoredShipping {
    return storedShipping(this.options.setting())
  }

  private enqueue(op: () => Promise<void>): Promise<void> {
    const next = this.chain.then(op)
    this.chain = next.catch((error: Error) => {
      this.log(`Log shipping: ${error.message}`)
    })
    return this.chain
  }

  /** Chooses the store in use and lets the host's drain run. */
  async start(): Promise<void> {
    this.started = true
    await this.enqueue(async () => {
      await this.startNow()
    })
    // A cluster being created is waited for again; an online one re-firewalled.
    if (!this.stopped) this.provisioner.resume()
  }

  /** The master's hourly tick: a provisioned cluster's firewall follows the master's address. */
  async tick(): Promise<void> {
    await this.provisioner.tick()
  }

  private async startNow(): Promise<void> {
    if (this.stopped) return
    try {
      await this.startOn(this.value())
    } catch (error) {
      // A start that fails leaves the local store in use and its drain
      // running: nothing else would ever resume it.
      if (this.active == null) {
        this.host.useStore(this.host.local())
        this.host.useSystemSource(this.host.linkSource())
        this.host.resume()
      }
      throw error
    }
  }

  private async startOn(value: StoredShipping): Promise<void> {
    if (value.store !== 'opensearch') {
      this.host.meta.set(SWITCH_META, undefined)
      this.host.resume()
      return
    }
    const target = this.tryBuild(value)
    if (target == null) return
    this.target = target
    const record = this.record()
    const same =
      record != null &&
      record.target.url === target.url &&
      record.target.username === target.username &&
      record.target.prefix === target.prefix
    if (same && record.phase === 'done') {
      this.swapCalls(value)
      this.installedRetention = value.retentionDays
      void this.refresh(target, value.retentionDays)
      return
    }
    if (same && record.phase === 'clear') this.swapCalls(value)
    const launched = same ? record : this.newRecord(target)
    // Before the copy the local store is still the one in use: its drain
    // runs, as a live connect leaves it (the copy pauses it).
    if (launched.phase === 'install') this.host.resume()
    this.launch(launched, localOperator)
  }

  /** Waits for the queued work and the switch under way. */
  async idle(): Promise<void> {
    for (;;) {
      const chain = this.chain
      await chain
      const run = this.run
      if (run != null) await run.done
      if (chain === this.chain && run === this.run) return
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    await this.provisioner.stop()
    this.cancel(false)
    this.stopProbe()
    await this.chain
    const closing = new Set([this.target, this.active])
    this.target = undefined
    this.active = undefined
    for (const target of closing)
      if (target != null) await target.client.destroy()
  }

  /** Acts on a saved value: connects, disconnects, or updates in place. */
  async apply(
    value: SettingValue,
    actor: Actor = localOperator,
  ): Promise<void> {
    await this.enqueue(async () => {
      if (!this.started || this.stopped) return
      const next = storedShipping(value)
      if (next.store !== 'opensearch') {
        await this.disconnect(next, actor)
        return
      }
      if (this.target == null || this.target.key !== keyOf(next)) {
        this.connect(next, actor)
        return
      }
      if (this.target.credentials !== credentialsOf(next)) this.rebuild(next)
      if (
        this.installedRetention != null &&
        this.installedRetention !== next.retentionDays
      )
        await this.reinstall(next)
      if (this.active != null && this.flags?.tailMb !== next.tailMb)
        this.setFlags({ system: true, tailMb: next.tailMb })
    })
  }

  private build(value: StoredShipping): Target {
    const client = new OpenSearchClient(
      {
        url: value.url!,
        username: value.username!,
        password: value.password!,
        ...(value.caCertificate == null
          ? {}
          : { caCertificate: value.caCertificate }),
      },
      {
        ...this.options.client,
        allowHttp: this.options.testEndpoints === true,
      },
    )
    const store = new ShippedStore(
      {
        client,
        prefix: value.indexPrefix,
        retentionDays: (): number => this.value().retentionDays,
        now: this.now,
      },
      (ok, error) => {
        // Only the store in use reports (before any swap, the one being
        // switched to); one closed, replaced or still waiting for its swap
        // reports nothing.
        if ((this.active ?? this.target)?.store === store)
          this.outcome('write', ok, error)
      },
    )
    return {
      key: keyOf(value),
      credentials: credentialsOf(value),
      url: value.url!,
      username: value.username!,
      prefix: value.indexPrefix,
      client,
      store,
      source: new OpenSearchSystemSource(client, value.indexPrefix),
    }
  }

  private newRecord(target: Target): SwitchRecord {
    const now = this.now()
    return {
      to: 'opensearch',
      phase: 'install',
      copied: 0,
      total: 0,
      startedAt: now,
      target: {
        url: target.url,
        username: target.username,
        prefix: target.prefix,
      },
      since: now - LOCAL_RETENTION_DAYS * DAY_MS,
    }
  }

  private record(): SwitchRecord | undefined {
    const text = this.host.meta.get(SWITCH_META)
    if (text == null) return undefined
    try {
      return JSON.parse(text) as SwitchRecord
    } catch {
      return undefined
    }
  }

  private save(record: SwitchRecord): void {
    this.host.meta.set(SWITCH_META, JSON.stringify(record))
    this.options.onSwitch?.(statusOf(record))
  }

  /** A new connection to another cluster or prefix: a switch to it. */
  private connect(value: StoredShipping, actor: Actor): void {
    this.cancel()
    // The target in use stays until the new one's swap; one that never
    // reached its swap is superseded and closed.
    const previous = this.target
    if (previous != null && previous !== this.active) {
      this.rejectedBefore += previous.store.rejectedRows
      void previous.client.destroy()
    }
    // The status shows the saved connection: nothing read from the cluster
    // in use describes it until its install step or a probe of it does.
    this.cluster = undefined
    this.installedRetention = undefined
    this.retention = { mode: 'master' }
    const target = this.tryBuild(value)
    // Unusable, the store in use stays; the next save tries again.
    this.target = target ?? this.active
    if (target != null) this.launch(this.newRecord(target), actor)
  }

  /**
   * Builds the saved connection's target. One that cannot be built (a
   * stored `http://` URL on a master started without --test-endpoints)
   * leaves the store in use, its drain running, and a notice.
   */
  private tryBuild(value: StoredShipping): Target | undefined {
    try {
      const target = this.build(value)
      this.unusable = undefined
      return target
    } catch (error) {
      this.unusable = connectionMessage(error)
      this.log(
        `Log shipping: the saved OpenSearch connection cannot be used: ${this.unusable}`,
      )
      if (this.active == null) this.host.resume()
      return undefined
    }
  }

  /** The same cluster with a new password or CA: a new client in place. */
  private rebuild(value: StoredShipping): void {
    const old = this.target!
    const next = this.build(value)
    this.rejectedBefore += old.store.rejectedRows
    this.target = next
    // Only the target in use is the host's; one being switched to reaches
    // the host at its swap.
    if (this.active === old) {
      this.active = next
      this.host.useStore(next.store)
      this.host.useSystemSource(next.source)
    }
    void old.store.close()
  }

  /**
   * After a restart on a finished switch: reads the cluster for the status,
   * and installs again what an older master left (nothing, usually).
   */
  private async refresh(target: Target, retentionDays: number): Promise<void> {
    await this.probeOnce()
    if (this.target !== target || this.stopped) return
    try {
      const installed = await installIndices(
        target.client,
        target.prefix,
        retentionDays,
      )
      if (this.target !== target) return
      this.retention = {
        mode: installed.retention,
        ...(installed.message == null ? {} : { message: installed.message }),
      }
    } catch {
      // The probe reports an unreachable cluster.
    }
  }

  private async reinstall(value: StoredShipping): Promise<void> {
    const target = this.target!
    try {
      const installed = await installIndices(
        target.client,
        target.prefix,
        value.retentionDays,
      )
      this.installedRetention = value.retentionDays
      this.retention = {
        mode: installed.retention,
        ...(installed.message == null ? {} : { message: installed.message }),
      }
    } catch (error) {
      this.retention = {
        ...this.retention,
        message: `The retention policy was not updated: ${connectionMessage(error)}`,
      }
    }
  }

  private async disconnect(value: StoredShipping, actor: Actor): Promise<void> {
    this.cancel(false)
    this.stopProbe()
    const target = this.target
    const active = this.active
    this.target = undefined
    if (active != null) {
      await this.host.pause()
      this.host.useStore(this.host.local())
      this.host.useSystemSource(this.host.linkSource())
      this.setFlags({ system: false, tailMb: value.tailMb })
      this.host.resume()
      this.active = undefined
      this.host.meta.set(SWITCH_META, undefined)
      this.options.audit?.(actor, 'logs.store', 'local')
      this.log('Log records are kept in the local store again')
    } else {
      // A switch under way is abandoned: the local store still has every row.
      this.host.meta.set(SWITCH_META, undefined)
      this.host.resume()
    }
    for (const closing of new Set([target, active]))
      if (closing != null) {
        this.rejectedBefore += closing.store.rejectedRows
        await closing.client.destroy()
      }
    this.cluster = undefined
    this.installedRetention = undefined
    this.retention = { mode: 'master' }
    this.failingSince = undefined
    this.unusable = undefined
  }

  /**
   * Ends the switch under way. A drain its copy held is resumed on the store
   * still in use, unless the caller swaps or resumes the host itself.
   */
  private cancel(resume = true): void {
    const run = this.run
    if (run == null) return
    run.cancelled = true
    run.release = resume
    if (run.timer != null) this.timers.clearTimeout(run.timer)
    run.wake?.()
    this.run = undefined
    if (resume && run.paused === true) this.host.resume()
  }

  private launch(record: SwitchRecord, actor: Actor): void {
    this.cancel()
    const run: SwitchRun = {
      record,
      actor,
      cancelled: false,
      done: Promise.resolve(),
    }
    run.done = this.runSwitch(run)
    this.run = run
  }

  private async sleep(run: SwitchRun, ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      run.wake = resolve
      run.timer = this.timers.setTimeout(resolve, ms)
    })
    run.wake = undefined
    run.timer = undefined
  }

  /** Runs the switch's steps; a failed step retries after 5, 10, 20 … 300 s. */
  private async runSwitch(run: SwitchRun): Promise<void> {
    await Promise.resolve()
    let delay = 5000
    while (!run.cancelled) {
      try {
        await this.step(run)
        delay = 5000
        if (run.record.phase === 'done') break
      } catch (error) {
        if (run.cancelled) break
        // Until the swap the drain runs on the store in use (the local one,
        // or the OpenSearch a switch moves away from) through the backoff,
        // and a retried copy pauses it again. Into the local store the
        // drain writes records the copy has not read: its cursor moves only
        // toward older records, so the retry starts over, the drain's new
        // records and ended sessions copied too and the records already
        // copied written again under the same ids. Into another store it
        // writes nothing the copy reads, so the cursor is kept.
        if (run.paused === true) {
          run.paused = false
          this.host.resume()
          if (this.active == null && run.record.phase === 'copy') {
            run.record.cursor = { stream: 'device_command' }
            run.record.copied = 0
          }
        }
        run.record.error = connectionMessage(error)
        this.save(run.record)
        this.log(
          `Switching the log store to OpenSearch, step ${run.record.phase}: ${run.record.error}; retrying in ${delay / 1000} s`,
        )
        await this.sleep(run, delay)
        delay = Math.min(delay * 2, 300_000)
      }
    }
    if (this.run === run) this.run = undefined
  }

  private async step(run: SwitchRun): Promise<void> {
    const record = run.record
    const target = (): Target => this.target!
    if (record.phase === 'install') {
      const value = this.value()
      const t = target()
      const info = await t.client.info()
      const installed = await installIndices(
        t.client,
        t.prefix,
        value.retentionDays,
      )
      const health = await t.client.health()
      const ism = await t.client.ismAvailable()
      if (run.cancelled) return
      this.installedRetention = value.retentionDays
      this.retention = {
        mode: installed.retention,
        ...(installed.message == null ? {} : { message: installed.message }),
      }
      this.cluster = {
        version: info.version,
        clusterName: health.clusterName,
        health: health.status,
        ism,
      }
      // The copy's estimate: every local record, past the 30 days too.
      const status = await this.host.local().status()
      if (run.cancelled) return
      record.total = status.counts.deviceCommands + status.counts.sshSessions
      record.cursor = { stream: 'device_command' }
      record.phase = 'copy'
      delete record.error
      this.save(record)
      return
    }
    if (record.phase === 'copy') {
      await this.copy(run)
      return
    }
    if (record.phase === 'swap') {
      this.swapCalls(this.value())
      run.paused = false
      record.phase = 'clear'
      delete record.error
      this.save(record)
      return
    }
    if (record.phase === 'clear') {
      await this.host.clearLocal(() => run.cancelled === true)
      if (run.cancelled) return
      record.phase = 'done'
      delete record.error
      this.save(record)
      this.options.audit?.(run.actor, 'logs.store', 'opensearch')
      this.log(
        `Log records are kept in OpenSearch at ${new URL(target().url).host} (${record.copied} copied from the local store)`,
      )
    }
  }

  /** Copies the local store's last 30 days, page by page, the drain held. */
  private async copy(run: SwitchRun): Promise<void> {
    const record = run.record
    await this.host.pause()
    run.paused = true
    if (run.cancelled) {
      // Cancelled while the pause was awaited.
      if (run.release === true) this.host.resume()
      return
    }
    const local = this.host.local()
    record.cursor ??= { stream: 'device_command' }
    const limit = this.options.pageSize ?? 1000
    for (;;) {
      if (run.cancelled) return
      const cursor: NonNullable<SwitchRecord['cursor']> = record.cursor!
      const query = {
        since: record.since,
        limit,
        ...(cursor.before == null ? {} : { before: cursor.before }),
      }
      let rows: OutboxRow[]
      let next: string | undefined
      if (cursor.stream === 'device_command') {
        const page = await local.deviceCommands(query)
        rows = page.records.map(commandRow)
        next = page.next
      } else {
        // Every session the local store keeps: one that started before
        // `since` and ended after it too (prune's coalesce("end", start)).
        const page = await local.sshSessions(query, { kept: true })
        rows = page.records.map(sessionRow)
        next = page.next
      }
      // A connect or disconnect while the page was read cancelled the run
      // before it replaced the target: a cancelled run writes nowhere. The
      // target is read only now, so a password change copies on with it.
      if (run.cancelled) return
      if (rows.length > 0) await this.target!.store.write(rows)
      if (run.cancelled) return
      record.copied += rows.length
      delete record.error
      if (next != null) record.cursor = { stream: cursor.stream, before: next }
      else if (cursor.stream === 'device_command')
        record.cursor = { stream: 'ssh_session' }
      else {
        delete record.cursor
        record.total = record.copied
        record.phase = 'swap'
        this.save(record)
        return
      }
      this.save(record)
    }
  }

  /** The swap: the store, the system source and the flags, then the drain runs. */
  private swapCalls(value: StoredShipping): void {
    const target = this.target!
    const previous = this.active
    this.host.useStore(target.store)
    this.host.useSystemSource(target.source)
    this.setFlags({ system: true, tailMb: value.tailMb })
    this.host.resume()
    this.active = target
    if (previous != null && previous !== target) {
      this.rejectedBefore += previous.store.rejectedRows
      void previous.client.destroy()
    }
    this.startProbe()
  }

  /** The nodes' flags, then the master's own. */
  private setFlags(flags: LogFlags): void {
    this.flags = { ...flags }
    this.host.configureNodes(flags)
    this.options.onLogConfigure?.(flags)
  }

  private startProbe(): void {
    if (this.probe != null) return
    this.probe = this.timers.setInterval(() => {
      void this.probeOnce()
    }, PROBE_MS)
  }

  private stopProbe(): void {
    if (this.probe == null) return
    this.timers.clearInterval(this.probe)
    this.probe = undefined
  }

  /**
   * Whether the status's connection is `target`'s: the saved one, which a
   * target kept in use after a saved connection could not be built is not.
   */
  private shown(target: Target): boolean {
    return this.target === target && target.key === keyOf(this.value())
  }

  /**
   * Reads the health of the cluster in use once. The connection the status
   * shows is the saved one: while a switch to another is under way, the
   * probe of the one in use reports only its reachability.
   */
  async probeOnce(): Promise<void> {
    const probed = (): Target | undefined => this.active ?? this.target
    const target = probed()
    if (target == null || this.stopped) return
    try {
      const health = await target.client.health()
      if (probed() !== target) return
      if (this.shown(target)) {
        this.cluster = {
          ...this.cluster,
          clusterName: health.clusterName,
          health: health.status,
        }
        if (this.cluster.version == null) {
          const info = await target.client.info()
          const ism = await target.client.ismAvailable()
          // Another target may have been installed meanwhile, with its own.
          if (probed() !== target) return
          if (this.shown(target) && this.cluster.version == null)
            this.cluster = { ...this.cluster, version: info.version, ism }
        }
      }
      this.outcome('probe', true)
    } catch (error) {
      if (probed() !== target) return
      this.outcome('probe', false, connectionMessage(error))
    }
  }

  private outcome(kind: 'write' | 'probe', ok: boolean, error?: string): void {
    const entry: ShippingOutcome = {
      at: this.now(),
      ok,
      ...(error == null ? {} : { error }),
    }
    if (kind === 'write') this.lastWrite = entry
    else this.lastProbe = entry
    if (ok) this.failingSince = undefined
    else this.failingSince ??= entry.at
  }

  /** What `GET /api/v2/logs/opensearch` answers. */
  status(): OpenSearchStatus {
    const value = this.value()
    const record = this.record()
    const opensearch = value.store === 'opensearch'
    return {
      store: value.store,
      ...(opensearch && value.url != null
        ? {
            connection: {
              host: new URL(value.url).host,
              username: value.username ?? '',
              ...this.cluster,
            },
          }
        : {}),
      ...(record == null ? {} : { switch: statusOf(record) }),
      queue: {
        ...this.host.queue(),
        boundBytes: this.bound.boundBytes(),
        droppedSystem: this.bound.droppedSystem,
      },
      ...(this.lastWrite == null ? {} : { lastWrite: this.lastWrite }),
      ...(this.lastProbe == null ? {} : { lastProbe: this.lastProbe }),
      ...(this.failingSince == null
        ? {}
        : { unreachableSince: this.failingSince }),
      rejected:
        this.rejectedBefore +
        (this.target?.store.rejectedRows ?? 0) +
        (this.active != null && this.active !== this.target
          ? this.active.store.rejectedRows
          : 0),
      ...(value.provisioned == null ? {} : { provisioned: value.provisioned }),
      retentionDays: opensearch ? value.retentionDays : LOCAL_RETENTION_DAYS,
      retention: opensearch ? this.retention.mode : 'master',
      ...(opensearch && this.retention.message != null
        ? { retentionMessage: this.retention.message }
        : {}),
      systemSource: this.host.systemSource().kind,
    }
  }

  /** What needs a person: OpenSearch unreachable for 5 minutes, a failing switch, the queue at its bound. */
  notices(): string[] {
    const out: string[] = []
    if (
      this.active != null &&
      this.failingSince != null &&
      this.now() - this.failingSince >= UNREACHABLE_NOTICE_MS
    )
      out.push(
        `OpenSearch is unreachable since ${new Date(this.failingSince).toISOString()}: ${this.host.queue().rows} rows waiting in the send queue`,
      )
    if (this.unusable != null)
      out.push(
        `The saved OpenSearch connection cannot be used, so log records are not sent to it: ${this.unusable}`,
      )
    const error = this.run?.record.error
    if (error != null)
      out.push(
        `Switching the log store to OpenSearch is failing at its ${this.run!.record.phase} step: ${error}`,
      )
    const bound = this.bound.notice()
    if (bound != null) out.push(bound)
    return out
  }

  /** `POST /api/v2/logs/opensearch/check`: tries a connection without saving it. */
  async check(actor: Actor, body: unknown): Promise<OpenSearchCheckResult> {
    allow(actor, 'settings.change')
    allow(actor, 'signIn.change')
    const input = (body ?? {}) as Record<string, unknown>
    if (typeof input.url !== 'string') throw new Error('url is required')
    const username = asUsername(input.username)
    let password: string
    if (
      typeof input.password === 'object' &&
      input.password != null &&
      (input.password as { keep?: unknown }).keep === true
    ) {
      const stored = this.value()
      if (stored.password == null) throw new Error('No stored password to keep')
      let origin: string | undefined
      try {
        origin = new URL(input.url).origin
      } catch {
        origin = input.url
      }
      keptFor(origin, username, stored)
      password = stored.password
    } else password = asPassword(input.password)
    const caCertificate =
      input.caCertificate == null || input.caCertificate === ''
        ? undefined
        : asCaCertificate(input.caCertificate)
    return await checkConnection(
      {
        url: input.url,
        username,
        password,
        ...(caCertificate == null ? {} : { caCertificate }),
      },
      {
        ...this.options.client,
        allowHttp: this.options.testEndpoints === true,
      },
    )
  }
}
