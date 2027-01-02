import {
  DEVICE_FARM_REGION,
  DeviceFarmError,
  deviceFarmCall,
} from '../../shared/aws/deviceFarm.js'
import { allow, can } from '../permissions.js'
import { Forbidden, type Actor } from '../roles.js'
import type { Settings, SettingsArea, SettingValue } from '../settings.js'

/**
 * Cloud accounts: the API keys of the providers pools and hosts run on. They
 * live in the master's database (the `cloudAccounts` settings area), so they
 * are in its encrypted backups; a key is write-only once stored.
 */

export const cloudProviders = ['digitalocean', 'nomac', 'aws'] as const
export type CloudProviderName = (typeof cloudProviders)[number]

export interface CloudAccount {
  /** A slug chosen when the account is added; pools and hosts refer to it. */
  id: string
  name: string
  provider: CloudProviderName
  /** The API key; an `aws` account's secret access key. */
  key: string
  /**
   * Whether an administrator set its key: only then may a host be made in
   * it, since the host's droplet belongs to whoever holds the account.
   */
  adminKeyed?: true
  /** An `aws` account's access key id. */
  accessKeyId?: string
  /** An `aws` account's region, for EC2 later; Device Farm is in us-west-2. */
  region?: string
  /** An `aws` account's Device Farm project: a name or a project ARN. */
  deviceFarmProject?: string
}

export interface CloudAccountsSetting {
  accounts: CloudAccount[]
}

export const providerNames: Record<CloudProviderName, string> = {
  digitalocean: 'DigitalOcean',
  nomac: 'NoMac',
  aws: 'Amazon Web Services',
}

/** An `aws` account's region when none is given. */
export const DEFAULT_AWS_REGION = 'us-west-2'
/** An `aws` account's Device Farm project when none is given. */
export const DEFAULT_DEVICE_FARM_PROJECT = 'mason'

// A long-lived key id: the account stores no session token, so a temporary
// (ASIA…) one would always be refused.
const accessKeyIdFormat = /^AKIA[A-Z0-9]{16}$/
const regionFormat = /^[a-z]{2}(-[a-z]+)+-\d$/
const projectArnFormat =
  /^arn:aws:devicefarm:[a-z0-9-]+:\d{12}:project:[0-9a-f-]{36}$/

const slug = /^[a-z0-9][a-z0-9-]{0,39}$/
const keyFormats: Record<CloudProviderName, RegExp[]> = {
  digitalocean: [/^dop_v1_[0-9a-f]{64}$/, /^[A-Za-z0-9_-]{20,200}$/],
  nomac: [/^nmk_[A-Za-z0-9_-]{16,200}$/],
  aws: [/^[A-Za-z0-9/+=]{40}$/],
}
const keyNames: Record<CloudProviderName, string> = {
  digitalocean: 'a DigitalOcean API token',
  nomac: 'a NoMac API key (nmk_…)',
  aws: 'an AWS secret access key (40 characters)',
}

/** The readable fields of an `aws` account, checked, with their defaults. */
function awsFields(
  id: string,
  account: Record<string, unknown>,
): Required<
  Pick<CloudAccount, 'accessKeyId' | 'region' | 'deviceFarmProject'>
> {
  const { accessKeyId } = account
  if (typeof accessKeyId === 'string' && accessKeyId.startsWith('ASIA'))
    throw new Error(
      `account ${id}: accessKeyId ${accessKeyId.slice(0, 4)}… is a temporary key id; temporary credentials are not supported, so use a long-lived access key (AKIA…)`,
    )
  if (typeof accessKeyId !== 'string' || !accessKeyIdFormat.test(accessKeyId))
    throw new Error(
      `account ${id}: accessKeyId is an AWS access key id (AKIA and 16 letters or digits)`,
    )
  const region = account.region ?? DEFAULT_AWS_REGION
  if (typeof region !== 'string' || !regionFormat.test(region))
    throw new Error(`account ${id}: region is an AWS region such as us-west-2`)
  const project = account.deviceFarmProject ?? DEFAULT_DEVICE_FARM_PROJECT
  if (
    typeof project !== 'string' ||
    (project.startsWith('arn:')
      ? !projectArnFormat.test(project)
      : project.trim() === '' ||
        project.length > 256 ||
        /[\p{Cc}]/u.test(project))
  )
    throw new Error(
      `account ${id}: deviceFarmProject is a project name of 1 to 256 characters or a Device Farm project ARN`,
    )
  return { accessKeyId, region, deviceFarmProject: project }
}

/** The readable fields an account carries: an `aws` account's three. */
function readable(
  account: CloudAccount,
): Pick<CloudAccount, 'accessKeyId' | 'region' | 'deviceFarmProject'> {
  return account.provider === 'aws'
    ? {
        accessKeyId: account.accessKeyId,
        region: account.region,
        deviceFarmProject: account.deviceFarmProject,
      }
    : {}
}

/** The stored accounts, for code on the master. */
export function storedAccounts(
  value: SettingValue | undefined,
): CloudAccount[] {
  return ((value as CloudAccountsSetting | undefined)?.accounts ?? []).filter(
    (account) => typeof account.key === 'string',
  )
}

/** A slug for an account named `name`, unique among `taken`. */
export function accountId(name: string, taken: string[]): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'account'
  let id = base
  for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`
  return id
}

/**
 * The `cloudAccounts` settings area. `usedBy` names what refers to an
 * account (pools, hosts, test machines not yet destroyed), so an account in
 * use cannot be removed.
 */
export function cloudAccountsArea(
  usedBy: (id: string) => string[],
  /** Whether an account makes the host, whose key only an administrator changes. */
  makesHost: (id: string) => boolean = () => false,
): SettingsArea {
  /** Another key could re-make the host in someone else's account. */
  const guard = (
    accounts: CloudAccount[],
    stored: CloudAccount[],
    actor: Actor,
  ): void => {
    for (const old of stored) {
      const kept = accounts.find((account) => account.id === old.id)
      if (
        (kept == null || kept.key !== old.key) &&
        makesHost(old.id) &&
        !can(actor, 'hosts.change')
      )
        throw new Forbidden(
          `Account ${old.id} makes the host; only an administrator changes it`,
        )
    }
  }
  /** An account removed, or moved to another provider, while something uses it. */
  const inUse = (accounts: CloudAccount[], stored: CloudAccount[]): void => {
    for (const old of stored) {
      const kept = accounts.find((account) => account.id === old.id)
      if (kept != null && kept.provider === old.provider) continue
      const users = usedBy(old.id)
      if (users.length > 0)
        throw new Error(
          `Account ${old.id} is used by ${users.join(', ')}; change or remove ${users.length === 1 ? 'it' : 'them'} first`,
        )
    }
  }
  return {
    validate: (input, previous, context): SettingValue => {
      const value = (input ?? {}) as Record<string, unknown>
      if (value.accounts != null && !Array.isArray(value.accounts))
        throw new Error('accounts is a list')
      const stored = storedAccounts(previous)
      const accounts = ((value.accounts ?? []) as unknown[]).map(
        (entry): CloudAccount => {
          const account = (entry ?? {}) as Record<string, unknown>
          const id = account.id
          if (typeof id !== 'string' || !slug.test(id))
            throw new Error(
              'account.id is a slug: lowercase letters, digits and dashes',
            )
          const provider = account.provider
          if (!cloudProviders.includes(provider as CloudProviderName))
            throw new Error(
              `account ${id}: provider is ${cloudProviders.slice(0, -1).join(', ')} or ${cloudProviders.at(-1)}`,
            )
          const name = account.name
          if (
            typeof name !== 'string' ||
            name.trim() === '' ||
            name.length > 80 ||
            /[\p{Cc}]/u.test(name)
          )
            throw new Error(`account ${id}: name is up to 80 characters`)
          let key = account.key
          // A new key is an administrator's only when one entered it.
          let adminKeyed = can(context.actor, 'hosts.change')
          if (
            key != null &&
            typeof key === 'object' &&
            (key as { keep?: unknown }).keep === true
          ) {
            const kept = stored.find(
              (old) => old.id === id && old.provider === provider,
            )
            if (kept == null)
              throw new Error(`account ${id}: no stored key to keep`)
            key = kept.key
            adminKeyed = kept.adminKeyed === true
          }
          // The same key again keeps whoever vouched for it.
          const same = stored.find(
            (old) => old.id === id && old.provider === provider,
          )
          if (same != null && same.key === key && same.adminKeyed === true)
            adminKeyed = true
          if (
            typeof key !== 'string' ||
            !keyFormats[provider as CloudProviderName].some((format) =>
              format.test(key as string),
            )
          )
            throw new Error(
              `account ${id}: key is ${keyNames[provider as CloudProviderName]}`,
            )
          let fields = {}
          if (provider === 'aws') fields = awsFields(id, account)
          else
            for (const field of ['accessKeyId', 'region', 'deviceFarmProject'])
              if (account[field] != null)
                throw new Error(
                  `account ${id}: ${field} is for AWS accounts only`,
                )
          return {
            id,
            name: name.trim(),
            provider: provider as CloudProviderName,
            key,
            ...(adminKeyed ? { adminKeyed: true as const } : {}),
            ...fields,
          }
        },
      )
      const ids = new Set<string>()
      for (const account of accounts) {
        if (ids.has(account.id))
          throw new Error(`Account ${account.id} is listed twice`)
        ids.add(account.id)
      }
      guard(accounts, stored, context.actor)
      inUse(accounts, stored)
      return { accounts }
    },
    // Again as the value is written: a host or a test machine may have
    // been recorded meanwhile.
    check: (value, current, actor): void => {
      const accounts = (value as unknown as CloudAccountsSetting).accounts
      const stored = storedAccounts(current)
      guard(accounts, stored, actor)
      inUse(accounts, stored)
    },
    // Each account's key is a secret one level down.
    redact: (value): SettingValue => ({
      ...value,
      accounts: ((value.accounts ?? []) as CloudAccount[]).map((account) => ({
        ...account,
        key: { set: typeof account.key === 'string' },
      })),
    }),
  }
}

/** What a check of an account's key found. */
export interface AccountCheck {
  state: 'ok' | 'refused' | 'timeout' | 'unavailable' | 'error'
  checkedAt: number
  /** Why it is not ok. */
  message?: string
  digitalocean?: { email: string; dropletLimit: number; status: string }
  nomac?: {
    /** Spendable credit in dollars. */
    credit: number
    spendableSeconds: number
    concurrency: number
    spendingBlocked: boolean
  }
  aws?: {
    /** The account's Device Farm free trial, when it has one. */
    trialMinutes?: { total: number; remaining: number }
    /** Unmetered remote-access device slots, by platform (ANDROID, IOS). */
    unmeteredDevices: Record<string, number>
    /** The Device Farm project; a name not made yet is made on first use. */
    project: { name: string; arn: string } | { name: string; missing: true }
  }
}

/** An account as the API and the Cloud page show it: the key only as set. */
export interface AccountView {
  id: string
  name: string
  provider: CloudProviderName
  key: { set: true }
  /** Whether an administrator set its key, so a host may be made in it. */
  adminKeyed: boolean
  /** An `aws` account's access key id, region and Device Farm project. */
  accessKeyId?: string
  region?: string
  deviceFarmProject?: string
  /** A `nomac` account's most Macs at once, as NoMac last said. */
  mostMacs?: number
  check?: AccountCheck
}

export interface CloudAccountsOptions {
  settings: Settings
  now: () => number
  fetch?: typeof fetch
  /** API bases; fakes in tests. */
  endpoints?: { digitalocean?: string; nomac?: string; aws?: string }
  /** How long a check may take. */
  timeoutMs?: number
  log?: (line: string) => void
}

const CACHE_MS = 60_000
/** How often NoMac is asked for the most Macs an account runs at once. */
const MOST_MACS_MS = 5 * 60_000

/** Adds, checks and removes cloud accounts through the `cloudAccounts` area. */
export class CloudAccounts {
  private readonly checks = new Map<string, AccountCheck>()
  /**
   * What NoMac last said each account's most Macs at once is, by account:
   * the key it was asked with, and when it is asked next.
   */
  private readonly macs = new Map<
    string,
    { key: string; next: number; most?: number }
  >()
  /** The accounts NoMac answered for with no number, each logged once. */
  private readonly numberless = new Set<string>()
  private readingMacs: Promise<void> | undefined
  constructor(private readonly options: CloudAccountsOptions) {}

  /** The stored accounts with their keys, for code on the master. */
  all(): CloudAccount[] {
    return storedAccounts(this.options.settings.value('cloudAccounts'))
  }
  get(id: string): CloudAccount | undefined {
    return this.all().find((account) => account.id === id)
  }

  /**
   * The most Macs a NoMac account runs at once, as NoMac last said for its
   * key; undefined for any other account, and until NoMac has said.
   */
  mostMacs(id: string): number | undefined {
    const account = this.get(id)
    return account == null ? undefined : this.knownMost(account)
  }

  /** `mostMacs` of an account already read. */
  private knownMost({ id, provider, key }: CloudAccount): number | undefined {
    const known = this.macs.get(id)
    return provider === 'nomac' && known?.key === key ? known.most : undefined
  }

  /**
   * Asks NoMac for each of its accounts' most Macs, five minutes after the
   * last ask or at once after `limitReached`. No answer, or one with no
   * number, keeps the last. Never rejects; calls share a read under way.
   */
  async readMostMacs(): Promise<void> {
    this.readingMacs ??= this.askMostMacs()
      .catch((error: unknown) =>
        this.options.log?.(
          `NoMac's limits were not read: ${(error as Error).message}`,
        ),
      )
      .finally(() => {
        this.readingMacs = undefined
      })
    await this.readingMacs
  }

  private async askMostMacs(): Promise<void> {
    const now = this.options.now()
    const accounts = this.all().filter(({ provider }) => provider === 'nomac')
    for (const id of this.macs.keys())
      if (!accounts.some((account) => account.id === id)) this.macs.delete(id)
    await Promise.all(
      accounts.map(async (account) => {
        const known = this.macs.get(account.id)
        if (known?.key === account.key && now < known.next) return
        await this.askMost(account)
      }),
    )
  }

  /** Asks NoMac for one account's most Macs; the next ask is five minutes on. */
  private async askMost(account: CloudAccount): Promise<void> {
    const most = this.knownMost(account)
    this.macs.set(account.id, {
      key: account.key,
      // Before the answer: a start refused while it is under way asks again.
      next: this.options.now() + MOST_MACS_MS,
      ...(most == null ? {} : { most }),
    })
    try {
      await this.noMacCredits(account)
    } catch {
      // The last number stands; the account's own check says what is wrong.
    }
  }

  /** NoMac refused a start for the account's limit: its number is read again next. */
  limitReached(id: string): void {
    const known = this.macs.get(id)
    if (known != null) known.next = 0
  }

  /** Keeps what NoMac said: a whole number of at least 1, else the last one. */
  private keepMost(account: CloudAccount, most: number | undefined): void {
    // An answer for a key replaced since says nothing of the new one.
    if (this.get(account.id)?.key !== account.key) return
    if (most == null) {
      if (!this.numberless.has(account.id))
        this.options.log?.(
          `NoMac did not say how many Macs the account ${account.id} may run at once`,
        )
      this.numberless.add(account.id)
      return
    }
    this.numberless.delete(account.id)
    const known = this.macs.get(account.id)
    if (known?.key === account.key) known.most = most
    else
      this.macs.set(account.id, {
        key: account.key,
        next: this.options.now() + MOST_MACS_MS,
        most,
      })
  }

  list(actor: Actor): AccountView[] {
    allow(actor, 'settings.read')
    return this.all().map((account) => this.view(account))
  }

  private view(account: CloudAccount): AccountView {
    const check = this.checks.get(account.id)
    const mostMacs = this.knownMost(account)
    return {
      id: account.id,
      name: account.name,
      provider: account.provider,
      key: { set: true },
      adminKeyed: account.adminKeyed === true,
      ...readable(account),
      ...(mostMacs == null ? {} : { mostMacs }),
      ...(check == null ? {} : { check }),
    }
  }

  /** Every account but one, with their stored keys kept. */
  private kept(except?: string): Record<string, unknown>[] {
    return this.all()
      .filter((account) => account.id !== except)
      .map((account) => ({
        id: account.id,
        name: account.name,
        provider: account.provider,
        key: { keep: true },
        ...readable(account),
      }))
  }

  async add(actor: Actor, input: unknown): Promise<AccountView> {
    allow(actor, 'settings.change')
    const body = (input ?? {}) as Record<string, unknown>
    const taken = this.all().map((account) => account.id)
    const id =
      body.id == null || body.id === ''
        ? accountId(typeof body.name === 'string' ? body.name : '', taken)
        : body.id
    if (typeof id === 'string' && taken.includes(id))
      throw new Error(`An account named ${id} already exists`)
    const key = typeof body.key === 'string' ? body.key.trim() : body.key
    const fields: Record<string, unknown> = {}
    for (const field of ['accessKeyId', 'region', 'deviceFarmProject']) {
      const value = body[field]
      if (value != null && value !== '')
        fields[field] = typeof value === 'string' ? value.trim() : value
    }
    await this.options.settings.set(actor, 'cloudAccounts', {
      accounts: [
        ...this.kept(),
        { id, name: body.name, provider: body.provider, key, ...fields },
      ],
    })
    this.checks.delete(id as string)
    return await this.changed(id as string)
  }

  /** An account as it was just saved, with its most Macs when NoMac says it now. */
  private async changed(id: string): Promise<AccountView> {
    const account = this.get(id)!
    if (account.provider === 'nomac') await this.askMost(account)
    return this.view(account)
  }

  /**
   * Replaces an account's key, and an `aws` account's access key id with it
   * when given (AWS issues a new id with each new secret). Entered by an
   * administrator, the account may then hold the host; entered by a
   * manager, it may not.
   */
  async replaceKey(
    actor: Actor,
    id: string,
    input: unknown,
  ): Promise<AccountView> {
    allow(actor, 'settings.change')
    const account = this.get(id)
    if (account == null) throw new MissingAccount(id)
    const { key, accessKeyId } =
      (input as { key?: unknown; accessKeyId?: unknown } | null) ?? {}
    const newKeyId =
      accessKeyId == null || accessKeyId === ''
        ? undefined
        : typeof accessKeyId === 'string'
          ? accessKeyId.trim()
          : accessKeyId
    await this.options.settings.set(actor, 'cloudAccounts', {
      accounts: this.kept().map((entry) =>
        entry.id === id
          ? {
              ...entry,
              key: typeof key === 'string' ? key.trim() : key,
              ...(newKeyId === undefined ? {} : { accessKeyId: newKeyId }),
            }
          : entry,
      ),
    })
    this.checks.delete(id)
    return await this.changed(id)
  }

  async remove(actor: Actor, id: string): Promise<void> {
    allow(actor, 'settings.change')
    if (this.get(id) == null) throw new MissingAccount(id)
    await this.options.settings.set(actor, 'cloudAccounts', {
      accounts: this.kept(id),
    })
    this.checks.delete(id)
  }

  /** Checks an account's key; a result under a minute old is reused unless forced. */
  async check(actor: Actor, id: string, force = true): Promise<AccountView> {
    allow(actor, 'settings.read')
    const account = this.get(id)
    if (account == null) throw new MissingAccount(id)
    const cached = this.checks.get(id)
    if (
      force ||
      cached == null ||
      this.options.now() - cached.checkedAt >= CACHE_MS
    )
      this.checks.set(id, await this.probe(account))
    return this.view(account)
  }

  /** Every account, checked unless a check under a minute old exists. */
  async checked(actor: Actor): Promise<AccountView[]> {
    allow(actor, 'settings.read')
    return await Promise.all(
      this.all().map(
        async (account) => await this.check(actor, account.id, false),
      ),
    )
  }

  private async probe(account: CloudAccount): Promise<AccountCheck> {
    const checkedAt = this.options.now()
    try {
      return account.provider === 'digitalocean'
        ? {
            state: 'ok',
            checkedAt,
            digitalocean: await this.digitalOcean(account),
          }
        : account.provider === 'aws'
          ? { state: 'ok', checkedAt, aws: await this.aws(account) }
          : { state: 'ok', checkedAt, nomac: await this.noMac(account) }
    } catch (error) {
      const failure =
        error instanceof CheckFailed
          ? error
          : new CheckFailed('error', (error as Error).message)
      return { state: failure.state, checkedAt, message: failure.message }
    }
  }

  private async call(
    account: CloudAccount,
    base: string,
    route: string,
    signal = AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
  ): Promise<Record<string, unknown>> {
    const label = providerNames[account.provider]
    let response: Response
    try {
      response = await (this.options.fetch ?? fetch)(`${base}${route}`, {
        headers: {
          Authorization: `Bearer ${account.key}`,
          Accept: 'application/json',
        },
        signal,
      })
    } catch (error) {
      const name = (error as Error).name
      if (name === 'TimeoutError' || name === 'AbortError')
        throw new CheckFailed('timeout', `${label} did not answer in time`)
      throw new CheckFailed(
        'unavailable',
        `${label} is unreachable: ${(error as Error).message}`,
      )
    }
    const text = await response.text()
    let body: Record<string, unknown> = {}
    try {
      body = text === '' ? {} : (JSON.parse(text) as Record<string, unknown>)
    } catch {
      // A proxy's error page; the status says enough.
    }
    if (response.ok) return body
    if (response.status === 401 || response.status === 403)
      throw new CheckFailed('refused', `${label} refused the key`)
    if (response.status >= 500)
      throw new CheckFailed(
        'unavailable',
        `${label} answered ${response.status}; try again later`,
      )
    const detail =
      (body.message as string | undefined) ??
      (body.error as { message?: string } | undefined)?.message ??
      ''
    throw new CheckFailed(
      'error',
      `${label} answered ${response.status} ${detail}`.trim(),
    )
  }

  private async digitalOcean(
    account: CloudAccount,
  ): Promise<NonNullable<AccountCheck['digitalocean']>> {
    const body = await this.call(
      account,
      this.options.endpoints?.digitalocean ?? 'https://api.digitalocean.com/v2',
      '/account',
    )
    const info = (body.account ?? {}) as {
      email?: unknown
      droplet_limit?: unknown
      status?: unknown
    }
    return {
      email: String(info.email ?? ''),
      dropletLimit: Number(info.droplet_limit ?? 0),
      status: String(info.status ?? ''),
    }
  }

  /**
   * An `aws` account's Device Farm: its settings, then its project, by ARN
   * or by name. A name not made yet is not a failure: the engine makes it on
   * first use. Always in us-west-2, Device Farm's only region.
   */
  private async aws(
    account: CloudAccount,
  ): Promise<NonNullable<AccountCheck['aws']>> {
    const label = providerNames.aws
    const credentials = {
      accessKeyId: account.accessKeyId ?? '',
      secretAccessKey: account.key,
    }
    const call = async (
      target: string,
      body: Record<string, unknown> = {},
    ): Promise<Record<string, unknown>> => {
      try {
        return await deviceFarmCall(credentials, target, body, {
          ...(this.options.endpoints?.aws == null
            ? {}
            : { endpoint: this.options.endpoints.aws }),
          ...(this.options.fetch == null ? {} : { fetch: this.options.fetch }),
          now: () => new Date(this.options.now()),
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
        })
      } catch (error) {
        if (error instanceof DeviceFarmError) {
          if (error.kind === 'auth')
            throw new CheckFailed('refused', 'Device Farm refused the key')
          if (error.status >= 500 || error.kind === 'throttled')
            throw new CheckFailed(
              'unavailable',
              `Device Farm answered ${error.code}; try again later`,
            )
          throw new CheckFailed('error', error.message)
        }
        const name = (error as Error).name
        if (name === 'TimeoutError' || name === 'AbortError')
          throw new CheckFailed('timeout', `${label} did not answer in time`)
        throw new CheckFailed(
          'unavailable',
          `${label} is unreachable: ${(error as Error).message}`,
        )
      }
    }
    const settings = ((await call('GetAccountSettings')).accountSettings ??
      {}) as {
      trialMinutes?: { total?: unknown; remaining?: unknown }
      unmeteredRemoteAccessDevices?: Record<string, unknown>
    }
    const unmeteredDevices: Record<string, number> = {}
    for (const [platform, count] of Object.entries(
      settings.unmeteredRemoteAccessDevices ?? {},
    ))
      unmeteredDevices[platform] = Number(count)
    const wanted = account.deviceFarmProject ?? DEFAULT_DEVICE_FARM_PROJECT
    let project: NonNullable<AccountCheck['aws']>['project'] = {
      name: wanted,
      missing: true,
    }
    if (wanted.startsWith('arn:')) {
      const found = (
        await call('GetProject', { arn: wanted }).catch((error: unknown) => {
          // A project ARN that does not exist is a mistake; a name is not.
          if (
            error instanceof CheckFailed &&
            error.state === 'error' &&
            /NotFoundException/.test(error.message)
          )
            throw new CheckFailed(
              'error',
              `Device Farm has no project ${wanted} in ${DEVICE_FARM_REGION}`,
            )
          throw error
        })
      ).project as { name?: unknown; arn?: unknown } | undefined
      project = { name: String(found?.name ?? ''), arn: wanted }
    } else {
      let nextToken: string | undefined
      for (let page = 0; page < 50; page++) {
        const answer = await call(
          'ListProjects',
          nextToken == null ? {} : { nextToken },
        )
        const match = (
          (answer.projects ?? []) as Array<{ name?: unknown; arn?: unknown }>
        ).find((one) => one.name === wanted)
        if (match != null) {
          project = { name: wanted, arn: String(match.arn ?? '') }
          break
        }
        if (typeof answer.nextToken !== 'string') break
        nextToken = answer.nextToken
      }
    }
    return {
      ...(settings.trialMinutes == null
        ? {}
        : {
            trialMinutes: {
              total: Number(settings.trialMinutes.total ?? 0),
              remaining: Number(settings.trialMinutes.remaining ?? 0),
            },
          }),
      unmeteredDevices,
      project,
    }
  }

  private async noMac(
    account: CloudAccount,
  ): Promise<NonNullable<AccountCheck['nomac']>> {
    const base = this.options.endpoints?.nomac ?? 'https://nomac.app/api/v1'
    await this.call(account, base, '/me')
    return await this.noMacCredits(account)
  }

  /**
   * A NoMac account's credit and the most Macs it runs at once, 0 when NoMac
   * gives no whole number of at least 1. The number is kept (`keepMost`).
   */
  private async noMacCredits(
    account: CloudAccount,
  ): Promise<NonNullable<AccountCheck['nomac']>> {
    const base = this.options.endpoints?.nomac ?? 'https://nomac.app/api/v1'
    // One deadline for both reads: saving an account waits for them.
    const signal = AbortSignal.timeout(this.options.timeoutMs ?? 10_000)
    const body = await this.call(account, base, '/mac/credits', signal)
    const credits = (body.credits ?? {}) as {
      spendable_microunits?: unknown
      spendable_seconds?: unknown
      concurrency_limit?: unknown
      spending_blocked?: unknown
    }
    // `/account` has the number too, should the credit answer lack it.
    let said = credits.concurrency_limit
    let read = true
    if (said == null)
      try {
        const { limits } = (await this.call(
          account,
          base,
          '/account',
          signal,
        )) as { limits?: { macs?: unknown } }
        said = limits?.macs
      } catch {
        read = false
      }
    const most =
      Number.isSafeInteger(said) && (said as number) >= 1
        ? (said as number)
        : undefined
    if (read) this.keepMost(account, most)
    return {
      credit: Number(credits.spendable_microunits ?? 0) / 1_000_000,
      spendableSeconds: Number(credits.spendable_seconds ?? 0),
      concurrency: most ?? 0,
      spendingBlocked: credits.spending_blocked === true,
    }
  }
}

class CheckFailed extends Error {
  constructor(
    readonly state: Exclude<AccountCheck['state'], 'ok'>,
    message: string,
  ) {
    super(message)
  }
}

export class MissingAccount extends Error {
  constructor(id: string) {
    super(`No cloud account named ${id}`)
  }
}
