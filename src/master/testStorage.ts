import { randomBytes } from 'node:crypto'
import type {
  TestSpace,
  TestSpaceCors,
  TestSpaceCorsMethod,
  TestSpaceCreated,
  TestSpaceDeleteReason,
  TestSpaceState,
  TestStorageSetting,
} from '../shared/api/testStorage.js'
import { Conflict, NotFound } from './api.js'
import type { CloudAccount } from './cloud/accounts.js'
import { SPACES_GB_MONTH, type CloudProvider } from './cloud/digitalocean.js'
import { spacesRegions } from './cloud/regions.js'
import {
  mayHaveApplied,
  settled,
  transient,
  withSetupKey,
  type TransientOptions,
} from './cloud/spaceKeys.js'
import {
  checkKey,
  isSpaceName,
  SpaceClient,
  SpaceError,
  SpaceInterrupted,
  type SpaceCredentials,
} from './cloud/spaces.js'
import type { MasterDatabase } from './database.js'
import {
  hoursWithin,
  monthEnd,
  monthStart,
  type ChargedRow,
  type SpendOptions,
  type SpendSource,
} from './machines/spend.js'
import { creatorLimitedRole } from './keys.js'
import { asLabels } from './machines/bootstrap.js'
import { allow, can } from './permissions.js'
import { Forbidden, type Actor, type Role } from './roles.js'
import type { SettingsArea, SettingValue } from './settings.js'

/**
 * Test storage: private DigitalOcean Spaces made on request, each with an
 * access key granted `readwrite` on that Space only, so a test can store
 * and read objects without reaching any other Space. The key's secret is
 * answered once and never stored; its id is, so the key can be revoked.
 * Keys and buckets are made with a short-lived full-access setup key minted
 * from the cloud account's API token, as the host's Space is. A reaper
 * measures the Spaces hourly and tears down the expired, the ownerless,
 * the abandoned and the missing; their stored bytes count against the
 * one cloud budget. Every step is an audit row, which the master also
 * writes as a system-log line (`resourceEventLines`).
 */

/** A provider or Spaces failure after the gates: answered 502 with its sentence. */
export class TestStorageUpstream extends Error {}

/** The month's cloud spend could not be read, so the budget is closed: answered 503. */
export class TestStorageUnavailable extends Error {}

export const testStorageDefaults: TestStorageSetting = {
  defaultTtlHours: 168,
  maxTtlHours: 720,
  maxSpaces: 50,
}

/** A `test_storage` row. */
export interface TestStorageRow {
  name: string
  account: string
  region: string
  endpoint: string
  key_id: string | null
  owner: string
  owner_label: string
  state: TestSpaceState
  error: string | null
  attempts: number
  next_attempt_at: number | null
  created_at: number
  expires_at: number
  deleted_at: number | null
  delete_reason: TestSpaceDeleteReason | null
  bytes: number
  measured_at: number | null
  /**
   * 1 once the create found the name free and sent its PUT, so a bucket of
   * that name is this create's; 0 before, and after a PUT that found the
   * name taken. A teardown deletes the bucket only at 1.
   */
  made: number
  /** Its CORS as JSON (`TestSpaceCors`, defaults filled in), or NULL. */
  cors: string | null
  /** Its labels as a JSON array, `[]` when none. */
  labels: string
}

export interface TestStorageOptions {
  master: MasterDatabase
  /**
   * Names this master's Spaces keys, so other masters sharing the
   * DigitalOcean account (and its account ids) are left alone.
   */
  masterId: string
  /** The `testStorage` area's stored value. */
  setting: () => SettingValue | undefined
  /** The cloud accounts, with their keys. */
  accounts: () => CloudAccount[]
  /** An account's provider, holding its key. */
  provider: (account: string) => CloudProvider | undefined
  /** How the master reaches Spaces: a fake S3 endpoint in tests. */
  spaces?: {
    endpoint?: (region: string) => string
    fetch?: typeof fetch
    wait?: (ms: number, signal?: AbortSignal) => Promise<void>
    /**
     * The regions a new Space's name is looked for in, besides its own:
     * every Spaces region by default; tests name the ones their fakes serve.
     */
    regions?: string[]
  }
  /**
   * Why the one cloud budget refuses a create, read when the create asks:
   * this month's spend is at or over it. Throws `TestStorageUnavailable`
   * when the spend cannot be read.
   */
  budgetRefusal?: () => Promise<string | undefined> | string | undefined
  /** The reaper's pass interval: ten minutes. */
  tickMs?: number
  log?: (line: string) => void
}

const HOUR = 3_600_000
const MINUTE = 60_000
const DAY = 24 * HOUR
const LIVE = "('creating','ready','deleting')"
/** A `creating` row this old whose create is not running was left by a stopped master. */
const ABANDONED_MS = 15 * MINUTE
/**
 * How long after its request a create may still start a retry of a
 * transient failure. It bounds the retries, not the create: each step's
 * first try and the rollback still run after it. A create whose requests
 * all hang from the start answers its 502 by 182 s; one whose requests
 * start to hang part way can pass the 270 s the Go CLI waits.
 */
const CREATE_RETRY_MS = 120_000
/** From this many failed teardowns, the master's notices name the Space. */
const NOTICE_ATTEMPTS = 10
/** Who the reaper's teardowns and audit rows are by. */
const REAPER: Actor = { role: 'admin', label: 'reaper' }

const regionEndpoint = (region: string): string =>
  `https://${region}.digitaloceanspaces.com`
/** The scoped key of a Space of master `masterId`. */
const scopedKeyName = (masterId: string, name: string): string =>
  `mason-ts-${masterId}-${name}`
/** The create and teardown setup key of a Space, before `withSetupKey`'s `-setup`. */
const setupKeyName = (masterId: string, name: string): string =>
  `mason-tss-${masterId}-${name}`
/** The usage pass's setup key of a cloud account, before `withSetupKey`'s `-setup`. */
const usageKeyName = (masterId: string, account: string): string =>
  `mason-tsu-${masterId}-${account}`

const wholeNumber = (value: unknown, low: number, high: number): boolean =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= low &&
  value <= high

/** The `testStorage` area's value, its defaults filled in. */
export function testStorageSetting(
  value: SettingValue | undefined,
): TestStorageSetting {
  return { ...testStorageDefaults, ...(value as Partial<TestStorageSetting>) }
}

/**
 * The `testStorage` settings area: TTLs, the cap, and the DigitalOcean
 * account Spaces are made in. Read with `settings.read` and changed with
 * `settings.change`, as `cloud` is.
 */
export function testStorageArea(accounts: () => CloudAccount[]): SettingsArea {
  return {
    defaults: { ...testStorageDefaults },
    validate: (input): SettingValue => {
      if (input == null || typeof input !== 'object' || Array.isArray(input))
        throw new Error('testStorage is an object')
      const value = input as Record<string, unknown>
      for (const field of Object.keys(value))
        if (
          !['defaultTtlHours', 'maxTtlHours', 'maxSpaces', 'account'].includes(
            field,
          )
        )
          throw new Error(`testStorage has no field ${field.slice(0, 40)}`)
      const out = testStorageSetting(value)
      if (!wholeNumber(out.defaultTtlHours, 1, 720))
        throw new Error(
          'defaultTtlHours is a whole number of hours from 1 to 720',
        )
      if (!wholeNumber(out.maxTtlHours, 1, 720))
        throw new Error('maxTtlHours is a whole number of hours from 1 to 720')
      if (out.maxTtlHours < out.defaultTtlHours)
        throw new Error('maxTtlHours must be at least defaultTtlHours')
      if (!wholeNumber(out.maxSpaces, 1, 90))
        throw new Error('maxSpaces is a whole number from 1 to 90')
      if (out.account == null) delete out.account
      else if (
        typeof out.account !== 'string' ||
        !accounts().some(
          (account) =>
            account.id === out.account && account.provider === 'digitalocean',
        )
      )
        throw new Error(
          `account ${String(out.account).slice(0, 40)} is not a DigitalOcean cloud account`,
        )
      return out as unknown as SettingValue
    },
  }
}

const CORS_METHODS: TestSpaceCorsMethod[] = [
  'GET',
  'HEAD',
  'PUT',
  'POST',
  'DELETE',
]
const CORS_FIELDS = ['origins', 'methods', 'allowedHeaders', 'maxAgeSeconds']
/** A request header's name, as HTTP's token, or `*`. */
const headerName = /^(\*|[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100})$/

/** Whether a value is `*` or an `http(s)` origin with no path, query or credentials. */
function isOrigin(value: unknown): boolean {
  if (value === '*') return true
  if (typeof value !== 'string' || value.length > 200) return false
  try {
    const url = new URL(value)
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.origin === value
    )
  } catch {
    return false
  }
}

/**
 * A test Space's CORS, checked, its defaults (`allowedHeaders` `["*"]`,
 * `maxAgeSeconds` 3000) filled in. `field` names it in a refusal: `cors` in
 * a create's body, `` (none) in the cors route's.
 */
export function asTestSpaceCors(input: unknown, field = 'cors'): TestSpaceCors {
  const at = (name: string): string =>
    field === '' ? name : `${field}.${name}`
  if (input == null || typeof input !== 'object' || Array.isArray(input))
    throw new Error(`${field === '' ? 'The request' : field} is an object`)
  const body = input as Record<string, unknown>
  for (const name of Object.keys(body))
    if (!CORS_FIELDS.includes(name))
      throw new Error(
        `${field === '' ? 'The request' : field} has no field ${name.slice(0, 40)}`,
      )
  const { origins, methods, allowedHeaders, maxAgeSeconds } = body
  if (
    !Array.isArray(origins) ||
    origins.length < 1 ||
    origins.length > 20 ||
    !origins.every(isOrigin)
  )
    throw new Error(
      `${at('origins')} is 1 to 20 origins, each * or an http(s) origin with no path, as https://example.com`,
    )
  if (
    !Array.isArray(methods) ||
    methods.length < 1 ||
    methods.length > 5 ||
    new Set(methods).size !== methods.length ||
    !methods.every((method) =>
      CORS_METHODS.includes(method as TestSpaceCorsMethod),
    )
  )
    throw new Error(
      `${at('methods')} is 1 to 5 distinct methods of ${CORS_METHODS.join(', ')}`,
    )
  if (
    allowedHeaders != null &&
    (!Array.isArray(allowedHeaders) ||
      allowedHeaders.length > 20 ||
      !allowedHeaders.every(
        (header) => typeof header === 'string' && headerName.test(header),
      ))
  )
    throw new Error(
      `${at('allowedHeaders')} is up to 20 request header names, or *`,
    )
  if (maxAgeSeconds != null && !wholeNumber(maxAgeSeconds, 0, 86_400))
    throw new Error(
      `${at('maxAgeSeconds')} is a whole number of seconds from 0 to 86400`,
    )
  return {
    origins: origins as string[],
    methods: methods as TestSpaceCorsMethod[],
    allowedHeaders: (allowedHeaders as string[] | undefined) ?? ['*'],
    maxAgeSeconds: (maxAgeSeconds as number | undefined) ?? 3000,
  }
}

/**
 * The cors route's body: a new CORS, or `undefined` for `{"origins": []}`,
 * which clears it and names no other field.
 */
export function asTestSpaceCorsChange(
  input: unknown,
): TestSpaceCors | undefined {
  if (
    input != null &&
    typeof input === 'object' &&
    !Array.isArray(input) &&
    Array.isArray((input as { origins?: unknown }).origins) &&
    (input as { origins: unknown[] }).origins.length === 0
  ) {
    if (Object.keys(input).length !== 1)
      throw new Error('Clearing CORS is {"origins": []}, with no other field')
    return undefined
  }
  return asTestSpaceCors(input, '')
}

/**
 * A create's request, checked against the area's `maxTtlHours`. Its
 * `labels` follow a test machine's rule (`asLabels`).
 */
export function asTestStorageRequest(
  input: unknown,
  maxTtlHours: number,
): {
  region: string
  ttlHours?: number
  name: string
  cors?: TestSpaceCors
  labels: string[]
} {
  const body = (input ?? {}) as Record<string, unknown>
  if (typeof input !== 'object' || Array.isArray(input))
    throw new Error('The request is an object')
  if (typeof body.region !== 'string' || !spacesRegions.includes(body.region))
    throw new Error(`region is one of ${spacesRegions.join(', ')}`)
  if (body.ttlHours != null && !wholeNumber(body.ttlHours, 1, maxTtlHours))
    throw new Error(`ttlHours is a whole number from 1 to ${maxTtlHours}`)
  if (body.name != null && !isSpaceName(body.name))
    throw new Error(
      'name is a Space name: 3 to 63 lowercase letters, digits and dashes',
    )
  const cors = body.cors == null ? undefined : asTestSpaceCors(body.cors)
  const labels = body.labels == null ? [] : asLabels(body.labels)
  return {
    region: body.region,
    labels,
    ...(body.ttlHours == null ? {} : { ttlHours: body.ttlHours as number }),
    ...(cors == null ? {} : { cors }),
    name:
      (body.name as string | undefined) ??
      `mason-ts-${randomBytes(8).toString('hex')}`,
  }
}

/** The message of whatever a provider or Spaces call threw. */
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export class TestStorage {
  /** Names whose create is running in this process, and when each ends. */
  private readonly creating = new Map<string, Promise<void>>()
  /** Names being torn down, and their teardowns. */
  private readonly tearing = new Map<string, Promise<void>>()
  /** Names whose CORS is being changed, and when each change ends. */
  private readonly corsing = new Map<string, Promise<void>>()
  /** When each cloud account's Spaces were last measured, in this process. */
  private readonly measured = new Map<string, number>()
  private timer: NodeJS.Timeout | undefined
  private passing: Promise<void> | undefined
  /**
   * Set by `stop`, and never cleared: a running pass ends after its current
   * Space, and creates are refused for the rest of the master's shutdown.
   */
  private stopping = false
  /** Aborted by `stop`: a running create retries nothing more. */
  private readonly stopped = new AbortController()

  constructor(private readonly options: TestStorageOptions) {}

  private get db(): MasterDatabase['db'] {
    return this.options.master.db
  }
  private now(): number {
    return this.options.master.now()
  }
  private setting(): TestStorageSetting {
    return testStorageSetting(this.options.setting())
  }
  private client(region: string, credentials: SpaceCredentials): SpaceClient {
    return new SpaceClient(
      {
        endpoint:
          this.options.spaces?.endpoint?.(region) ?? regionEndpoint(region),
        region,
      },
      credentials,
      this.options.spaces?.fetch,
    )
  }
  private async settled<T>(request: () => Promise<T>): Promise<T> {
    return await settled(request, this.options.spaces?.wait)
  }
  /**
   * How `transient` retries a step of the create of Space `name`: on the
   * master's clock, by `deadline`, until the master stops, each retry logged.
   */
  private retry(
    name: string,
    step: string,
    deadline: number,
  ): TransientOptions {
    return {
      now: (): number => this.now(),
      deadline,
      signal: this.stopped.signal,
      retrying: (error, waitMs): void => {
        this.log(
          `Test Space ${name}: ${step} failed (${messageOf(error)}); trying again in ${waitMs / 1000} s`,
        )
      },
    }
  }
  /** Runs a step of a create inside `transient`, by the create's deadline. */
  private async transient<T>(
    name: string,
    step: string,
    deadline: number,
    request: () => Promise<T>,
  ): Promise<T> {
    return await transient(
      request,
      this.options.spaces?.wait,
      this.retry(name, step, deadline),
    )
  }
  /**
   * Whether this account holds a bucket named `name` at the client's region.
   * A probe of a name no bucket holds first waits out the new setup key's
   * refusals, so the lasting 403 of another account's bucket answers at
   * once (as not this account's: its create says the name is taken)
   * instead of after `settled`'s twelve tries.
   */
  private async held(client: SpaceClient, name: string): Promise<boolean> {
    const probe = `mason-probe-${randomBytes(12).toString('hex')}`
    await this.settled(async () => await client.exists(probe))
    return await client.exists(name).catch((error: unknown) => {
      if (error instanceof SpaceError && error.status === 403) return false
      throw error
    })
  }
  private log(line: string): void {
    ;(this.options.log ?? ((text: string): void => console.log(text)))(line)
  }

  /**
   * The caller's principal: its label when it is a person's session
   * (`account:<id>`) or an API key (`key:<id>`). A host session's actor and
   * the local operator cannot use test storage.
   */
  private principal(actor: Actor): string {
    allow(actor, 'testStorage.use')
    if (!/^(account:\d+|key:.+)$/.test(actor.label))
      throw new Forbidden('This caller cannot use test storage')
    return actor.label
  }

  /**
   * Whether a row is the caller's: its own, or, for a caller with an
   * account, that account's or one of that account's keys'.
   */
  private owns(actor: Actor, row: TestStorageRow): boolean {
    if (row.owner === actor.label) return true
    const account = actor.accountId ?? actor.creator
    if (account == null) return false
    if (row.owner === `account:${account}`) return true
    if (!row.owner.startsWith('key:')) return false
    const key = this.db
      .prepare('SELECT creator FROM api_keys WHERE id=?')
      .get(row.owner.slice('key:'.length)) as
      | { creator: number | null }
      | undefined
    return key?.creator != null && Number(key.creator) === account
  }

  private sees(actor: Actor, row: TestStorageRow): boolean {
    return can(actor, 'testStorage.admin') || this.owns(actor, row)
  }

  private row(name: string): TestStorageRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM test_storage WHERE name=?')
      .get(name) as TestStorageRow | undefined
    return row == null ? undefined : { ...row }
  }

  /** A row the caller may see; any other is the same 404 as an unknown name. */
  private visible(actor: Actor, name: string): TestStorageRow {
    this.principal(actor)
    const row = this.row(name)
    if (row == null || !this.sees(actor, row))
      throw new NotFound(`No test Space named ${name}`)
    return row
  }

  private view(row: TestStorageRow): TestSpace {
    return {
      name: row.name,
      region: row.region,
      endpoint: row.endpoint,
      bucketUrl: `https://${row.name}.${row.region}.digitaloceanspaces.com`,
      owner: row.owner,
      ownerLabel: row.owner_label,
      state: row.state,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      bytes: row.bytes,
      ...(row.measured_at == null ? {} : { measuredAt: row.measured_at }),
      ...(row.deleted_at == null ? {} : { deletedAt: row.deleted_at }),
      ...(row.delete_reason == null ? {} : { deleteReason: row.delete_reason }),
      ...(row.error == null ? {} : { error: row.error }),
      ...(row.cors == null
        ? {}
        : { cors: JSON.parse(row.cors) as TestSpaceCors }),
      labels: JSON.parse(row.labels) as string[],
    }
  }

  /** The person's or the key's name, for the row. */
  private ownerLabel(principal: string): string {
    const [kind, id] = principal.split(/:(.*)/s) as [string, string]
    const row = (
      kind === 'account'
        ? this.db
            .prepare('SELECT name FROM accounts WHERE id=?')
            .get(Number(id))
        : this.db.prepare('SELECT name FROM api_keys WHERE id=?').get(id)
    ) as { name: string | null } | undefined
    return row?.name ?? principal
  }

  /** The account Spaces are made in: `testStorage.account`, else the only DigitalOcean account. */
  private account(): { id: string; provider: CloudProvider } {
    const wanted = this.setting().account
    const digitalocean = this.options
      .accounts()
      .filter((account) => account.provider === 'digitalocean')
    let id: string
    if (wanted != null) {
      if (!digitalocean.some((account) => account.id === wanted))
        throw new Conflict(
          `testStorage.account names ${wanted}, which is not a DigitalOcean account`,
        )
      id = wanted
    } else {
      if (digitalocean.length !== 1)
        throw new Conflict(
          'No DigitalOcean account for test storage: set testStorage.account',
        )
      id = digitalocean[0]!.id
    }
    const provider = this.options.provider(id)
    if (provider?.createSpacesKey == null || provider.deleteSpacesKey == null)
      throw new Conflict(`Account ${id} cannot make Spaces keys`)
    return { id, provider }
  }

  /** What refers to a cloud account, so it cannot be removed while it holds test Spaces. */
  usedBy(account: string): string[] {
    const { n } = this.db
      .prepare(
        `SELECT COUNT(*) n FROM test_storage WHERE account=? AND state IN ${LIVE}`,
      )
      .get(account) as { n: number }
    return n === 0 ? [] : [`test storage (${n} Spaces)`]
  }

  /**
   * Makes a private Space and a key granted `readwrite` on it only, checks
   * the key can write, read and delete there, and answers the key's secret,
   * which is never stored. A failure after the name is reserved removes
   * whatever was made.
   */
  async create(actor: Actor, input: unknown): Promise<TestSpaceCreated> {
    // Transient DigitalOcean and Spaces failures are retried until then.
    const deadline = this.now() + CREATE_RETRY_MS
    const principal = this.principal(actor)
    const setting = this.setting()
    const request = asTestStorageRequest(input, setting.maxTtlHours)
    const { name, region } = request
    if (this.stopping)
      throw new Conflict(
        'The master is stopping; make the Space once it is back',
      )
    const budget = await this.options.budgetRefusal?.()
    if (budget != null) throw new Conflict(budget)
    // `stop` may have run during the budget's read, and waits only for
    // creates already in `creating`.
    if (this.stopping)
      throw new Conflict(
        'The master is stopping; make the Space once it is back',
      )
    const { id: account, provider } = this.account()
    const now = this.now()
    const expiresAt = now + (request.ttlHours ?? setting.defaultTtlHours) * HOUR
    const endpoint = regionEndpoint(region)
    this.options.master.transaction(() => {
      if (this.row(name) != null)
        throw new Conflict(`A test Space named ${name} already exists`)
      const { n } = this.db
        .prepare(`SELECT COUNT(*) n FROM test_storage WHERE state IN ${LIVE}`)
        .get() as { n: number }
      if (n >= setting.maxSpaces)
        throw new Conflict(
          `Test storage is at its limit of ${setting.maxSpaces} Spaces; delete one first`,
        )
      this.db
        .prepare(
          "INSERT INTO test_storage(name,account,region,endpoint,owner,owner_label,state,created_at,expires_at,cors,labels) VALUES(?,?,?,?,?,?,'creating',?,?,?,?)",
        )
        .run(
          name,
          account,
          region,
          endpoint,
          principal,
          this.ownerLabel(principal),
          now,
          expiresAt,
          request.cors == null ? null : JSON.stringify(request.cors),
          JSON.stringify(request.labels),
        )
      this.options.master.audit(actor, 'testStorage.create', name)
    })
    let ended!: () => void
    this.creating.set(
      name,
      new Promise<void>((resolve) => {
        ended = resolve
      }),
    )
    let made = false
    let key: { id: string; secret: string } | undefined
    try {
      await withSetupKey(
        provider,
        setupKeyName(this.options.masterId, name),
        (at, credentials) => this.client(at, credentials),
        async (at) => {
          const admin = at(region)
          const refuse = (): never => {
            throw new Conflict(
              `A Space named ${name} already exists in this account`,
            )
          }
          // Mason never adopts a bucket it did not make for test storage.
          if (
            await this.transient(
              name,
              'the name probe',
              deadline,
              async () => await this.held(admin, name),
            )
          )
            refuse()
          // A key's grant names a bucket, not a region, and a name may be
          // held in more than one region of the account: the other regions
          // are asked together, and one holding the name refuses it. A
          // region that cannot answer is logged, not waited on, so an
          // outage there does not stop creates here.
          const others = (this.options.spaces?.regions ?? spacesRegions).filter(
            (other) => other !== region,
          )
          const holds = await Promise.all(
            others.map(async (where) => {
              try {
                return await this.held(at(where), name)
              } catch (error) {
                this.log(
                  `Test Space ${name}: ${where} could not say whether it holds the name: ${messageOf(error)}`,
                )
                return false
              }
            }),
          )
          if (holds.includes(true)) refuse()
          // The name is free, so the PUT may make the bucket even if its
          // answer is lost: recorded before the PUT, so a teardown after a
          // stop removes it, and never before; undone if no try made one.
          this.markMade(actor, name, true)
          made = true
          // Whether a try so far may have made the bucket: it got no
          // answer, or a server error, rather than a refusal.
          let maybeMade = false
          try {
            await this.transient(name, 'the bucket PUT', deadline, async () => {
              try {
                await this.settled(async () => await admin.create(name, false))
              } catch (error) {
                // The name was free at the probe, so the bucket is the one
                // that try made. After refusals only, it is someone else's.
                if (
                  maybeMade &&
                  error instanceof SpaceError &&
                  error.code === 'BucketAlreadyOwnedByYou'
                )
                  return
                maybeMade ||= mayHaveApplied(error)
                throw error
              }
            })
          } catch (error) {
            if (
              !maybeMade ||
              (error instanceof SpaceError &&
                error.code === 'BucketAlreadyExists')
            ) {
              // No try made a bucket, so one of that name is someone
              // else's: never this create's to remove.
              this.markMade(actor, name, false)
              made = false
            }
            throw error
          }
          // CORS is a full-access key's to set, so it is set here, before
          // the scoped key exists; a failure rolls the create back.
          const cors = request.cors
          if (cors != null)
            await this.transient(
              name,
              'the CORS PUT',
              deadline,
              async () =>
                await this.settled(async () => await admin.putCors(name, cors)),
            )
        },
        // A setup key left behind is not this create's failure: the
        // Space's teardown deletes it by name.
        (error) => {
          this.log(
            `Setup key ${setupKeyName(this.options.masterId, name)}-setup could not be deleted; the Space's teardown deletes it: ${messageOf(error)}`,
          )
        },
        this.options.spaces?.wait,
        this.retry(name, 'the setup key', deadline),
      )
      // A key made by a try whose answer was lost is never recorded: the
      // Space's teardown deletes it by name.
      key = await this.transient(
        name,
        'the scoped key',
        deadline,
        async () =>
          await provider.createSpacesKey!(
            scopedKeyName(this.options.masterId, name),
            [{ bucket: name, permission: 'readwrite' }],
          ),
      )
      const keyId = key.id
      // Recorded at once, so the key can be revoked (and is backed up) before the check.
      this.options.master.transaction(() => {
        this.stillCreating(
          this.db
            .prepare(
              "UPDATE test_storage SET key_id=? WHERE name=? AND state='creating'",
            )
            .run(keyId, name).changes,
          name,
        )
        this.options.master.audit(actor, 'testStorage.key', name)
      })
      const scoped = this.client(region, {
        accessKeyId: key.id,
        secretAccessKey: key.secret,
      })
      // One object for every try: the last deletes what an earlier one left.
      const object = checkKey()
      await this.transient(
        name,
        'the key check',
        deadline,
        async () =>
          await this.settled(async () => await scoped.check(name, object)),
      )
      this.options.master.transaction(() => {
        this.stillCreating(
          this.db
            .prepare(
              "UPDATE test_storage SET state='ready' WHERE name=? AND state='creating'",
            )
            .run(name).changes,
          name,
        )
        this.options.master.audit(actor, 'testStorage.ready', name)
      })
      return {
        name,
        region,
        endpoint,
        bucketUrl: `https://${name}.${region}.digitaloceanspaces.com`,
        accessKeyId: key.id,
        secretAccessKey: key.secret,
        owner: principal,
        createdAt: now,
        expiresAt,
        ...(request.cors == null ? {} : { cors: request.cors }),
        labels: request.labels,
      }
    } catch (error) {
      await this.rollback(actor, {
        name,
        region,
        provider,
        made,
        ...(key == null ? {} : { keyId: key.id }),
      })
      if (error instanceof Conflict) throw error
      if (error instanceof SpaceError && error.code === 'BucketAlreadyExists')
        throw new Conflict(error.message)
      if (
        error instanceof SpaceError &&
        error.code === 'BucketAlreadyOwnedByYou'
      )
        throw new Conflict(error.message)
      throw new TestStorageUpstream(
        `Test Space ${name} could not be made: ${messageOf(error)}`,
      )
    } finally {
      this.creating.delete(name)
      ended()
    }
  }

  /**
   * Records whether a bucket named `name` is its create's (`made`), with an
   * audit row (`testStorage.made` or `testStorage.unmade`), so the debounced
   * backup holds it: a restore that lost it would leave a bucket nothing
   * tracks, or remove one the create did not make.
   */
  private markMade(actor: Actor, name: string, made: boolean): void {
    this.options.master.transaction(() => {
      this.db
        .prepare('UPDATE test_storage SET made=? WHERE name=?')
        .run(made ? 1 : 0, name)
      this.options.master.audit(
        actor,
        made ? 'testStorage.made' : 'testStorage.unmade',
        name,
      )
    })
  }

  /** A create's write that changed no row: the row left `creating` another way. */
  private stillCreating(changes: number | bigint, name: string): void {
    if (Number(changes) === 0)
      throw new Conflict(
        `Test Space ${name} was deleted while it was being created`,
      )
  }

  /**
   * Undoes a failed create: its keys, then the Space if the create made it
   * (`remove`). A row still `creating` ends `deleted` (`failedCreate`); if
   * the rollback itself fails it is left `deleting` with its error for the
   * reaper. A row no longer `creating` is left as it is.
   */
  private async rollback(
    actor: Actor,
    made: {
      name: string
      region: string
      provider: CloudProvider
      made: boolean
      keyId?: string
    },
  ): Promise<void> {
    const { name, provider } = made
    let failure: string | undefined
    try {
      await this.remove(provider, {
        name,
        region: made.region,
        keyId: made.keyId,
        made: made.made,
      })
    } catch (error) {
      failure = messageOf(error)
    }
    this.options.master.transaction(() => {
      if (failure == null) {
        const changes = this.db
          .prepare(
            "UPDATE test_storage SET state='deleted',deleted_at=?,delete_reason='failedCreate' WHERE name=? AND state='creating'",
          )
          .run(this.now(), name).changes
        if (Number(changes) !== 0)
          this.options.master.audit(
            actor,
            'testStorage.deleted',
            `${name} failedCreate`,
          )
        return
      }
      const changes = this.db
        .prepare(
          "UPDATE test_storage SET state='deleting',delete_reason='failedCreate',error=?,next_attempt_at=NULL WHERE name=? AND state='creating'",
        )
        .run(failure, name).changes
      if (Number(changes) !== 0)
        this.options.master.audit(actor, 'testStorage.rollbackFailed', name)
    })
    if (failure != null)
      this.log(`Test Space ${name} could not be rolled back: ${failure}`)
  }

  /**
   * The caller's test Spaces, newest first, or every one for
   * `testStorage.admin`; with `deleted`, also those deleted in the last 30
   * days; with `label`, only those carrying it. No key id or secret is in
   * them.
   */
  list(
    actor: Actor,
    options: { deleted?: boolean; label?: string } = {},
  ): TestSpace[] {
    const { label } = options
    this.principal(actor)
    const rows = (
      this.db
        .prepare(
          `SELECT * FROM test_storage WHERE state IN ${LIVE} OR (? AND state='deleted' AND deleted_at>=?) ORDER BY created_at DESC, name`,
        )
        .all(options.deleted === true ? 1 : 0, this.now() - 30 * DAY) as Array<
        Record<string, unknown>
      >
    ).map((row) => ({ ...row }) as unknown as TestStorageRow)
    return rows
      .filter((row) => this.sees(actor, row))
      .map((row) => this.view(row))
      .filter((space) => label == null || space.labels.includes(label))
  }

  /** One test Space the caller may see, deleted ones included. */
  get(actor: Actor, name: string): TestSpace {
    return this.view(this.visible(actor, name))
  }

  /**
   * Moves a test Space to `deleting` and starts its teardown in the
   * background. A Space whose create is running is refused; one already
   * `deleting` is retried now.
   */
  delete(actor: Actor, name: string): TestSpace {
    const row = this.visible(actor, name)
    if (row.state === 'deleted')
      throw new NotFound(`No test Space named ${name}`)
    if (this.creating.has(name))
      throw new Conflict(
        `Test Space ${name} is still being created; delete it once the create ends`,
      )
    if (this.corsing.has(name))
      throw new Conflict(
        `Test Space ${name}'s CORS is being changed; delete it once that ends`,
      )
    this.options.master.transaction(() => {
      if (row.state === 'deleting')
        this.db
          .prepare('UPDATE test_storage SET next_attempt_at=? WHERE name=?')
          .run(this.now(), name)
      else {
        this.db
          .prepare(
            "UPDATE test_storage SET state='deleting',delete_reason='deleted' WHERE name=?",
          )
          .run(name)
        this.options.master.audit(actor, 'testStorage.delete', name)
      }
    })
    // Once the master is stopping, the row stays `deleting` and due, for
    // the next master's first pass.
    if (!this.stopping) void this.teardown(this.row(name)!, 'deleted', actor)
    return this.view(this.row(name)!)
  }

  /**
   * Changes a `ready` test Space's CORS, or clears it (`{"origins": []}`),
   * with a full-access setup key made for the change and deleted after,
   * then stores it and audits `testStorage.cors`. The owner's or
   * `testStorage.admin`'s, as read and delete are. A Space in any other
   * state is 409; a Spaces failure is `TestStorageUpstream` (502) and
   * leaves the row as it was.
   */
  async setCors(
    actor: Actor,
    name: string,
    input: unknown,
  ): Promise<TestSpace> {
    const row = this.visible(actor, name)
    const cors = asTestSpaceCorsChange(input)
    if (row.state !== 'ready' || this.creating.has(name))
      throw new Conflict(
        `Test Space ${name} is ${row.state}; its CORS changes only while it is ready`,
      )
    if (this.stopping)
      throw new Conflict(
        "The master is stopping; change the Space's CORS once it is back",
      )
    if (this.corsing.has(name))
      throw new Conflict(`Test Space ${name}'s CORS is already being changed`)
    const provider = this.options.provider(row.account)
    if (provider?.createSpacesKey == null || provider.deleteSpacesKey == null)
      throw new Conflict(`Account ${row.account} cannot make Spaces keys`)
    let ended!: () => void
    this.corsing.set(
      name,
      new Promise<void>((resolve) => {
        ended = resolve
      }),
    )
    try {
      try {
        await withSetupKey(
          provider,
          setupKeyName(this.options.masterId, name),
          (at, credentials) => this.client(at, credentials),
          async (at) => {
            const admin = at(row.region)
            await this.settled(async () => {
              if (cors == null) await admin.deleteCors(name)
              else await admin.putCors(name, cors)
            })
          },
          // As at create: the reaper's next measure, or the Space's teardown,
          // deletes a leftover setup key by name.
          (error) => {
            this.log(
              `Setup key ${setupKeyName(this.options.masterId, name)}-setup could not be deleted; the Space's teardown deletes it: ${messageOf(error)}`,
            )
          },
          this.options.spaces?.wait,
        )
      } catch (error) {
        throw new TestStorageUpstream(
          `The CORS of test Space ${name} could not be changed: ${messageOf(error)}`,
        )
      }
      this.options.master.transaction(() => {
        const changes = this.db
          .prepare(
            "UPDATE test_storage SET cors=? WHERE name=? AND state='ready'",
          )
          .run(cors == null ? null : JSON.stringify(cors), name).changes
        if (Number(changes) === 0)
          throw new Conflict(
            `Test Space ${name} was deleted while its CORS was being changed`,
          )
        this.options.master.audit(
          actor,
          'testStorage.cors',
          `${name} ${cors == null ? 'cleared' : 'set'}`,
        )
      })
      return this.view(this.row(name)!)
    } finally {
      this.corsing.delete(name)
      ended()
    }
  }

  /**
   * Revokes a Space's keys, the recorded one and then every key
   * `spacesKeys()` lists by its names (one whose id a stop or a lost answer
   * kept from the row, or a setup key a stop left inside `withSetupKey`),
   * then, when its create made it, empties and deletes the Space. When the
   * create never got as far as finding the name free (`made` false), a
   * bucket of that name is not Mason's and is left alone. A key or bucket
   * already gone is fine. Emptying stops between pages once `stopped`
   * answers true (`SpaceInterrupted`). Its setup key's create is tried once:
   * the listing before it is what finds a key whose answer was lost, so a
   * failure is retried by the next teardown, which lists again, and never
   * here, where the reaper's other Spaces would wait for it.
   */
  private async remove(
    provider: CloudProvider,
    space: {
      name: string
      region: string
      keyId: string | null | undefined
      made: boolean
    },
    stopped?: () => boolean,
  ): Promise<void> {
    const { name } = space
    // The keys first, so the holder cannot keep writing while it empties.
    if (space.keyId != null) await provider.deleteSpacesKey!(space.keyId)
    const stray = [
      scopedKeyName(this.options.masterId, name),
      `${setupKeyName(this.options.masterId, name)}-setup`,
    ]
    for (const key of (await provider.spacesKeys?.()) ?? [])
      if (stray.includes(key.name)) await provider.deleteSpacesKey!(key.id)
    if (!space.made) return
    await withSetupKey(
      provider,
      setupKeyName(this.options.masterId, name),
      (at, credentials) => this.client(at, credentials),
      async (at) => {
        await this.settled(
          async () => await at(space.region).destroy(name, stopped),
        )
      },
    )
  }

  /**
   * Revokes a Space's keys, then empties and deletes it if its create made
   * it (`remove`), and marks its row `deleted`. A key or bucket already gone is fine. On failure the row
   * stays `deleting` with its error, and the next attempt waits 1, 2, 4 …
   * minutes, up to an hour. One teardown per name runs at a time. `actor`
   * is who asked: the caller, or the reaper. It never rejects: a write that
   * fails is logged, and the row stays `deleting` for the next pass, so the
   * delete route's background teardown cannot end the process.
   */
  teardown(
    row: TestStorageRow,
    reason: TestSpaceDeleteReason,
    actor: Actor,
  ): Promise<void> {
    const running = this.tearing.get(row.name)
    if (running != null) return running
    const teardown = this.tearDown(row, reason, actor)
      .catch((error: unknown) => {
        this.log(
          `Test Space ${row.name}'s teardown could not be recorded: ${messageOf(error)}`,
        )
      })
      .finally(() => {
        this.tearing.delete(row.name)
      })
    this.tearing.set(row.name, teardown)
    return teardown
  }

  private async tearDown(
    row: TestStorageRow,
    reason: TestSpaceDeleteReason,
    actor: Actor,
  ): Promise<void> {
    const { name } = row
    try {
      const provider = this.options.provider(row.account)
      if (provider?.deleteSpacesKey == null || provider.createSpacesKey == null)
        throw new Error(`Account ${row.account} cannot reach its Spaces`)
      const current = this.row(name) ?? row
      await this.remove(
        provider,
        {
          name,
          region: row.region,
          keyId: current.key_id,
          made: Number(current.made) === 1,
        },
        () => this.stopping,
      )
    } catch (error) {
      if (error instanceof SpaceInterrupted) {
        // Not a failure: the row stays deleting, due, for the next pass.
        this.log(
          `Test Space ${name} was not emptied before the master stopped; the next pass goes on`,
        )
        return
      }
      const message = messageOf(error)
      const now = this.now()
      this.db
        .prepare(
          'UPDATE test_storage SET error=?,attempts=attempts+1,next_attempt_at=? + MIN(60, 1 << MIN(attempts, 6)) * ? WHERE name=?',
        )
        .run(message, now, MINUTE, name)
      this.log(`Test Space ${name} could not be deleted: ${message}`)
      return
    }
    const ended = this.row(name)?.delete_reason ?? reason
    this.options.master.transaction(() => {
      this.db
        .prepare(
          "UPDATE test_storage SET state='deleted',deleted_at=?,error=NULL,next_attempt_at=NULL,delete_reason=? WHERE name=?",
        )
        .run(this.now(), ended, name)
      this.options.master.audit(
        actor,
        'testStorage.deleted',
        `${name} ${ended}`,
      )
    })
  }

  /** Runs a reaper pass now, then every `tickMs` (ten minutes). */
  start(): void {
    void this.pass()
    this.timer = setInterval(
      () => {
        void this.pass()
      },
      this.options.tickMs ?? 10 * MINUTE,
    )
    this.timer.unref()
  }

  /**
   * Stops the timer and refuses new creates from now on, then waits for
   * `idle`: a running pass ends after its current Space, a teardown stops
   * between pages of objects (its row stays `deleting` for the next pass),
   * and a running create retries nothing more and answers, rolled back if
   * it fails, before the database closes. The instance stays stopped, like `Pools` and
   * `CloudHosts`: the rest of the master's shutdown, and the web listener
   * that closes after it, see the refusal.
   */
  async stop(): Promise<void> {
    clearInterval(this.timer)
    this.timer = undefined
    this.stopping = true
    this.stopped.abort()
    await this.idle()
  }

  /** Waits for a running pass, every running create, CORS change and background teardown. */
  async idle(): Promise<void> {
    await this.passing
    while (
      this.tearing.size > 0 ||
      this.creating.size > 0 ||
      this.corsing.size > 0
    )
      await Promise.all([
        ...this.tearing.values(),
        ...this.creating.values(),
        ...this.corsing.values(),
      ])
  }

  /**
   * One reaper pass: measure, then tear down the expired, those whose owner
   * is gone, abandoned creates, and failed teardowns that are due. Passes
   * never overlap: a call while one runs gets that pass. A pass that fails
   * logs one line.
   */
  pass(): Promise<void> {
    return (this.passing ??= this.reap()
      .catch((error: unknown) => {
        this.log(`Test storage pass failed: ${messageOf(error)}`)
      })
      .finally(() => {
        this.passing = undefined
      }))
  }

  private rows(
    where: string,
    ...params: Array<string | number>
  ): TestStorageRow[] {
    return (
      this.db
        .prepare(`SELECT * FROM test_storage WHERE ${where} ORDER BY name`)
        .all(...params) as Array<Record<string, unknown>>
    ).map((row) => ({ ...row }) as unknown as TestStorageRow)
  }

  private async reap(): Promise<void> {
    await this.measure()
    const now = this.now()
    for (const row of this.rows("state='ready' AND expires_at<=?", now)) {
      if (this.stopping) return
      await this.reapOne(row, 'expired')
    }
    for (const row of this.rows("state='ready'")) {
      if (this.stopping) return
      if (this.ownerGone(row.owner, now)) await this.reapOne(row, 'ownerGone')
    }
    for (const row of this.rows(
      "state='creating' AND created_at<=?",
      now - ABANDONED_MS,
    )) {
      if (this.stopping) return
      if (!this.creating.has(row.name)) await this.reapOne(row, 'abandoned')
    }
    for (const row of this.rows(
      "state='deleting' AND (next_attempt_at IS NULL OR next_attempt_at<=?)",
      now,
    )) {
      if (this.stopping) return
      if (!this.tearing.has(row.name))
        await this.teardown(row, row.delete_reason ?? 'deleted', REAPER)
    }
  }

  /**
   * Moves a row to `deleting` with the reaper's reason, audited as the
   * reaper in the same transaction, then tears it down. A row that changed
   * meanwhile, or is being torn down, is left to that; one whose CORS is
   * being changed is left to the next pass.
   */
  private async reapOne(
    row: TestStorageRow,
    reason: TestSpaceDeleteReason,
  ): Promise<void> {
    if (this.tearing.has(row.name) || this.corsing.has(row.name)) return
    let moved = false
    this.options.master.transaction(() => {
      moved =
        Number(
          this.db
            .prepare(
              "UPDATE test_storage SET state='deleting',delete_reason=? WHERE name=? AND state=?",
            )
            .run(reason, row.name, row.state).changes,
        ) !== 0
      if (moved)
        this.options.master.audit(
          REAPER,
          'testStorage.reap',
          `${row.name} ${reason}`,
        )
    })
    if (!moved) return
    await this.teardown(this.row(row.name)!, reason, REAPER)
  }

  /**
   * Whether a Space's owner can no longer use it: an account missing,
   * disabled or removed; a key missing, revoked or expired, or one whose
   * creator `MasterKeys.actor()` would refuse it for.
   */
  private ownerGone(owner: string, now: number): boolean {
    const live = (account: {
      disabled: unknown
      removed_at: unknown
    }): boolean => Number(account.disabled) === 0 && account.removed_at == null
    if (owner.startsWith('account:')) {
      const account = this.db
        .prepare('SELECT disabled,removed_at FROM accounts WHERE id=?')
        .get(Number(owner.slice('account:'.length))) as
        | { disabled: number; removed_at: number | null }
        | undefined
      return account == null || !live(account)
    }
    if (!owner.startsWith('key:')) return false
    const key = this.db
      .prepare(
        'SELECT k.role key_role,k.revoked,k.expires_at,k.creator,a.role,a.disabled,a.removed_at FROM api_keys k LEFT JOIN accounts a ON a.id=k.creator WHERE k.id=?',
      )
      .get(owner.slice('key:'.length)) as
      | {
          key_role: Role
          revoked: number
          expires_at: number | null
          creator: number | null
          role: string | null
          disabled: number | null
          removed_at: number | null
        }
      | undefined
    if (
      key == null ||
      Number(key.revoked) !== 0 ||
      (key.expires_at != null && key.expires_at <= now)
    )
      return true
    try {
      creatorLimitedRole(
        key.key_role,
        key.creator,
        key.role == null
          ? undefined
          : {
              role: key.role,
              disabled: key.disabled,
              removed_at: key.removed_at,
            },
      )
      return false
    } catch {
      return true
    }
  }

  /**
   * At most once an hour per cloud account: one setup key measures every
   * `ready` Space of the account at its own region. A Space that is gone is
   * torn down (`missing`); any other failure keeps the old figures.
   */
  private async measure(): Promise<void> {
    const now = this.now()
    const ready = this.rows("state='ready'")
    for (const account of new Set(ready.map((row) => row.account))) {
      if (this.stopping) return
      const last = this.measured.get(account)
      if (last != null && now - last < HOUR) continue
      this.measured.set(account, now)
      const missing: TestStorageRow[] = []
      try {
        const provider = this.options.provider(account)
        if (
          provider?.createSpacesKey == null ||
          provider.deleteSpacesKey == null
        )
          throw new Error(`Account ${account} cannot reach its Spaces`)
        // A usage key a stopped master left, and a ready Space's setup key a
        // create or a CORS change could not delete. A create or a CORS change
        // can start while the listing is awaited, so each Space's key is
        // checked again just before it is deleted.
        const leftovers = new Map<string, string | undefined>([
          [`${usageKeyName(this.options.masterId, account)}-setup`, undefined],
          ...ready
            .filter((row) => row.account === account)
            .map((row): [string, string] => [
              `${setupKeyName(this.options.masterId, row.name)}-setup`,
              row.name,
            ]),
        ])
        const busy = (space: string | undefined): boolean =>
          space != null && (this.corsing.has(space) || this.creating.has(space))
        for (const key of (await provider.spacesKeys?.()) ?? [])
          if (leftovers.has(key.name) && !busy(leftovers.get(key.name)))
            await provider.deleteSpacesKey(key.id)
        await withSetupKey(
          provider,
          usageKeyName(this.options.masterId, account),
          (at, credentials) => this.client(at, credentials),
          async (at) => {
            for (const row of ready.filter((one) => one.account === account)) {
              // A stop waits for this pass: it ends after the current Space.
              if (this.stopping) break
              try {
                const { bytes } = await this.settled(
                  async () => await at(row.region).usage(row.name),
                )
                this.db
                  .prepare(
                    'UPDATE test_storage SET bytes=?,measured_at=? WHERE name=?',
                  )
                  .run(bytes, this.now(), row.name)
              } catch (error) {
                if (
                  error instanceof SpaceError &&
                  error.code === 'NoSuchBucket'
                )
                  missing.push(row)
                else
                  this.log(
                    `Test Space ${row.name} could not be measured: ${messageOf(error)}`,
                  )
              }
            }
          },
        )
      } catch (error) {
        this.log(
          `Test storage in account ${account} could not be measured: ${messageOf(error)}`,
        )
      }
      for (const row of missing) await this.reapOne(row, 'missing')
    }
  }

  /**
   * Test storage's source of cloud spend, beside the pools' and test
   * machines': a row per Space, charged to its owner, of its measured bytes
   * at `SPACES_GB_MONTH` for the share of the month it was alive. A deleted
   * Space stops counting at `deleted_at`.
   */
  spendSource(): SpendSource {
    return {
      kind: 'testStorage',
      spends: (start): boolean =>
        this.db
          .prepare(
            'SELECT 1 FROM test_storage WHERE bytes>0 AND (deleted_at IS NULL OR deleted_at>?) LIMIT 1',
          )
          .get(start) != null,
      rows: async (start, end, options): Promise<ChargedRow[]> =>
        await Promise.resolve(this.spendRows(start, end, options)),
    }
  }

  private spendRows(
    start: number,
    end: number,
    { callers = false }: SpendOptions = {},
  ): ChargedRow[] {
    const monthHours = (monthEnd(start) - monthStart(start)) / 3_600_000
    return (
      this.db
        .prepare(
          `SELECT name,account,owner,bytes,created_at,deleted_at${callers ? ',labels' : ''} FROM test_storage WHERE bytes>0 AND created_at<? AND (deleted_at IS NULL OR deleted_at>?) ORDER BY name`,
        )
        .all(end, start) as Array<{
        name: string
        account: string
        owner: string
        bytes: number
        created_at: number
        deleted_at: number | null
        labels?: string
      }>
    ).map((row) => ({
      kind: 'testStorage',
      owner: row.owner,
      item: row.name,
      ...(row.labels == null
        ? {}
        : { labels: JSON.parse(row.labels) as string[] }),
      account: row.account,
      category: 'testStorage',
      dollars:
        ((hoursWithin(row.created_at, row.deleted_at ?? end, start, end) /
          monthHours) *
          row.bytes *
          SPACES_GB_MONTH) /
        2 ** 30,
    }))
  }

  /** Spaces whose teardown has failed ten times or more, for the master's notices. */
  notices(): string[] {
    return (
      this.db
        .prepare(
          "SELECT name,error FROM test_storage WHERE state='deleting' AND attempts>=? ORDER BY name",
        )
        .all(NOTICE_ATTEMPTS) as Array<{ name: string; error: string | null }>
    ).map(
      (row) =>
        `Test Space ${row.name} could not be deleted: ${row.error ?? 'unknown error'}`,
    )
  }
}
