import { isIPv4 } from 'node:net'
import type {
  OpenSearchOptions,
  ProvisionedCluster,
  ProvisionStatus,
} from '../../../shared/api/logShipping.js'
import type { CloudAccount } from '../../cloud/accounts.js'
import { DigitalOcean, ProviderError } from '../../cloud/digitalocean.js'
import { allow } from '../../permissions.js'
import { localOperator, type Actor } from '../../roles.js'
import {
  OpenSearchClient,
  OpenSearchError,
  type OpenSearchClientOptions,
  type OpenSearchConnection,
} from './client.js'

// Create on DigitalOcean: a Managed OpenSearch cluster made with a stored
// DigitalOcean account, waited for, its trusted sources limited to the
// master's public address, its credentials (and CA when it needs one) saved
// into the logShipping area, which connects it. Delete cluster removes a
// cluster Mason made. The cluster is not counted in cloud.monthlyBudget.

/** DigitalOcean's API. */
export const DIGITALOCEAN_API = 'https://api.digitalocean.com/v2'
/** Answers the caller's public address as plain text, as the cloud pools read it. */
export const PUBLIC_ADDRESS_URL = 'https://api.ipify.org'
/** How often a cluster being created is read. */
export const POLL_MS = 30_000
/** How long a cluster may take to come online. */
export const WAIT_LIMIT_MS = 45 * 60_000

/** A refused request, with the HTTP status the route answers. */
export class ProvisionRefused extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
    /** DigitalOcean's failure, when it refused: `quota`, `auth`, `other` … */
    readonly kind?: ProviderError['kind'],
  ) {
    super(message)
    this.name = 'ProvisionRefused'
  }
}

/** The parts of the logShipping value the Provisioner reads. */
export interface ProvisionSetting {
  store: 'local' | 'opensearch'
  url?: string
  provisioned?: ProvisionedCluster
  endpoints?: { digitalocean?: string; publicAddressUrl?: string }
}

export interface ProvisionTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realTimers: ProvisionTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
}

export interface ProvisionerOptions {
  /** The stored logShipping value. */
  setting: () => ProvisionSetting
  /** LogShipping.saveProvisioned: writes `provisioned` and other fields through Settings.set. */
  save: (
    actor: Actor,
    provisioned: ProvisionedCluster | null,
    fields?: Record<string, unknown>,
  ) => Promise<unknown>
  /** A stored cloud account. */
  account: (
    id: string,
  ) => Pick<CloudAccount, 'provider' | 'key' | 'adminKeyed'> | undefined
  /** The master's id; the cluster is `mason-logs-<its first 8>`. */
  masterId: () => string
  /** `endpoints` are used only on a master started with `--test-endpoints`. */
  testEndpoints: boolean
  audit?: (actor: Actor, action: string, target: string) => void
  log?: (line: string) => void
  now?: () => number
  timers?: ProvisionTimers
  pollMs?: number
  waitLimitMs?: number
  /** Reads the public address; the global fetch by default. */
  fetch?: typeof fetch
  /** Makes the DigitalOcean client for a token and an API base. */
  provider?: (token: string, api: string) => DigitalOcean
  client?: OpenSearchClientOptions
}

/** A failure of the cluster's certificate, which its CA may fix. */
const isTlsFailure = (error: unknown): boolean =>
  error instanceof OpenSearchError &&
  error.kind === 'unreachable' &&
  /certificate|self[- ]signed|CERT|SSL|TLS/i.test(error.message)

/** A failure worth another try at the next poll. */
const isTransient = (error: unknown): boolean =>
  (error instanceof ProviderError &&
    (error.kind === 'unavailable' || error.kind === 'rate')) ||
  (error instanceof OpenSearchError &&
    !isTlsFailure(error) &&
    (error.kind === 'unreachable' ||
      error.kind === 'busy' ||
      error.kind === 'unavailable'))

/**
 * An account whose key no administrator entered: whoever holds the account
 * holds the cluster and every record in it, so Mason makes and uses none
 * there (as `AccountNotVouched` refuses a cloud host).
 */
const notVouched = (account: string): ProvisionRefused =>
  new ProvisionRefused(
    `An administrator must re-enter the key of account ${account} before the logs cluster is made or used in it`,
    409,
  )

const major = (version: string): number => Number.parseInt(version, 10)

const text = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || value.trim() === '')
    throw new ProvisionRefused(`${name} is required`, 400)
  return value.trim()
}

/** A cluster's fields without its last error. */
function withoutError(cluster: ProvisionedCluster): ProvisionedCluster {
  const rest = { ...cluster }
  delete rest.error
  return rest
}

/**
 * Creates, waits for, firewalls, connects and deletes the Managed OpenSearch
 * cluster of the `logShipping` area's `provisioned` field.
 */
export class Provisioner {
  private readonly timers: ProvisionTimers
  private readonly now: () => number
  private readonly log: (line: string) => void
  private readonly pollMs: number
  private readonly waitLimitMs: number
  private chain: Promise<void> = Promise.resolve()
  private timer: unknown
  /** Bumped when a wait ends, so a wait's late timer does nothing. */
  private generation = 0
  private stopped = false

  constructor(private readonly config: ProvisionerOptions) {
    this.timers = config.timers ?? realTimers
    this.now = config.now ?? Date.now
    this.log = config.log ?? ((line): void => console.log(line))
    this.pollMs = config.pollMs ?? POLL_MS
    this.waitLimitMs = config.waitLimitMs ?? WAIT_LIMIT_MS
  }

  /** Runs one operation after the ones before it. */
  private serial<T>(op: () => Promise<T>): Promise<T> {
    const result = this.chain.then(op)
    this.chain = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private admin(actor: Actor): void {
    allow(actor, 'settings.change')
    allow(actor, 'signIn.change')
  }

  /** A stored DigitalOcean account whose key an administrator entered. */
  private vouched(
    accountId: string,
  ): Pick<CloudAccount, 'provider' | 'key' | 'adminKeyed'> {
    const account = this.config.account(accountId)
    if (account == null)
      throw new ProvisionRefused(`No cloud account ${accountId}`, 400)
    if (account.provider !== 'digitalocean')
      throw new ProvisionRefused(
        `${accountId} is not a DigitalOcean account`,
        400,
      )
    if (account.adminKeyed !== true) throw notVouched(accountId)
    return account
  }

  /** The DigitalOcean API for a token. */
  private api(token: string): DigitalOcean {
    const endpoint = this.config.testEndpoints
      ? this.config.setting().endpoints?.digitalocean
      : undefined
    return (
      this.config.provider ??
      ((key, api): DigitalOcean => new DigitalOcean(key, api))
    )(token, endpoint ?? DIGITALOCEAN_API)
  }

  /** The DigitalOcean API for a stored DigitalOcean account an administrator keyed. */
  private digitalOcean(accountId: string): DigitalOcean {
    return this.api(this.vouched(accountId).key)
  }

  /** `GET …/opensearch/options`: regions, versions 2 and later, the one-node sizes. */
  async options(actor: Actor, accountId: unknown): Promise<OpenSearchOptions> {
    this.admin(actor)
    const account = text(accountId, 'account')
    const offer = await this.digitalOcean(account).databaseOptions()
    return {
      account,
      regions: offer.regions,
      versions: offer.versions
        .filter((version) => major(version) >= 2)
        .sort((a, b) => major(a) - major(b)),
      sizes:
        offer.layouts.find((layout) => layout.num_nodes === 1)?.sizes ?? [],
    }
  }

  /** `POST …/opensearch/provision`: creates the cluster and starts the wait. */
  async start(actor: Actor, body: unknown): Promise<ProvisionStatus> {
    this.admin(actor)
    const input = (body ?? {}) as Record<string, unknown>
    const account = text(input.account, 'account')
    const region = text(input.region, 'region')
    const size = text(input.size, 'size')
    const given =
      input.version == null ? undefined : text(input.version, 'version')
    if (given != null && !(major(given) >= 2))
      throw new ProvisionRefused('Mason needs OpenSearch 2 or later', 400)
    return await this.serial(async () => {
      const value = this.config.setting()
      if (value.provisioned != null && value.provisioned.state !== 'failed')
        throw new ProvisionRefused('A cluster is already provisioned', 409)
      // A failed cluster that was created is still in the account: its
      // record is what Delete cluster deletes it by.
      if (value.provisioned != null && value.provisioned.databaseId !== '')
        throw new ProvisionRefused(
          `${value.provisioned.name} is still in your DigitalOcean account: delete it first`,
          409,
        )
      if (value.store === 'opensearch')
        throw new ProvisionRefused(
          'Disconnect first: the logs are kept in OpenSearch',
          409,
        )
      const vouched = this.vouched(account).key
      const api = this.api(vouched)
      const name = `mason-logs-${this.config.masterId().slice(0, 8)}`
      const createdAt = this.now()
      let version = given
      const base = { account, name, region, size, createdAt }
      try {
        if (version == null) {
          const versions = (await api.databaseOptions()).versions
            .filter((entry) => major(entry) >= 2)
            .sort((a, b) => major(a) - major(b))
          version = versions.pop()
          if (version == null)
            throw new ProviderError(
              'DigitalOcean offers no OpenSearch version 2 or later',
              'other',
            )
        }
        const database = await api.createDatabase({
          name,
          engine: 'opensearch',
          version,
          region,
          size,
          num_nodes: 1,
          tags: ['mason', 'mason-logs'],
        })
        const provisioned: ProvisionedCluster = {
          ...base,
          databaseId: database.id,
          version,
          state: 'creating',
        }
        // The account is checked again: its key may have been replaced
        // while the cluster was made, and the record would then point the
        // wait, the firewall and Delete at whoever holds the new key.
        const current = this.config.account(account)
        if (current?.adminKeyed !== true || current.key !== vouched) {
          const refusal = notVouched(account)
          await this.unrecorded(api, provisioned, refusal)
          throw refusal
        }
        try {
          await this.config.save(actor, provisioned)
        } catch (error) {
          // Unrecorded, the cluster would be billed with nothing to delete
          // it by: it goes again.
          await this.unrecorded(api, provisioned, error as Error)
          throw error
        }
        this.log(
          `Creating the Managed OpenSearch cluster ${name} on DigitalOcean (${region}, ${size}, version ${version})`,
        )
        // The first read at once, then every 30 s.
        this.wait(provisioned.databaseId, 0)
        return { provisioned }
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error
        const failed: ProvisionedCluster = {
          ...base,
          databaseId: '',
          version: version ?? '',
          state: 'failed',
          error: error.message,
        }
        await this.config.save(actor, failed)
        throw new ProvisionRefused(error.message, 400, error.kind)
      }
    })
  }

  /** Deletes a cluster just created that is not recorded. */
  private async unrecorded(
    api: DigitalOcean,
    cluster: ProvisionedCluster,
    error: Error,
  ): Promise<void> {
    this.log(
      `The new cluster ${cluster.name} was not recorded (${error.message}): deleting it`,
    )
    try {
      await api.deleteDatabase(cluster.databaseId)
    } catch (deleting) {
      this.log(
        `Deleting ${cluster.name} (${cluster.databaseId}) failed: ${(deleting as Error).message}; it is left in your DigitalOcean account`,
      )
    }
  }

  /** Reads the cluster after `ms`, until it is online. */
  private wait(databaseId: string, ms: number): void {
    if (this.stopped) return
    if (this.timer != null) this.timers.clearTimeout(this.timer)
    const generation = ++this.generation
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined
      if (generation !== this.generation) return
      this.serial(async () => {
        if (generation !== this.generation || this.stopped) return
        await this.poll(databaseId)
      }).catch((error: Error) => {
        this.log(`Waiting for the OpenSearch cluster: ${error.message}`)
      })
    }, ms)
  }

  /** Ends the wait under way. */
  private endWait(): void {
    this.generation++
    if (this.timer != null) this.timers.clearTimeout(this.timer)
    this.timer = undefined
  }

  /**
   * One read of a cluster being created; online, it is firewalled and
   * connected. Once it is online, a failure to connect it (the public
   * address, the firewall, the cluster's answer, the save) is tried again at
   * the next poll until the wait limit; only a certificate that its CA does
   * not fix ends it at once.
   */
  private async poll(databaseId: string): Promise<void> {
    const cluster = this.config.setting().provisioned
    if (
      cluster == null ||
      cluster.state !== 'creating' ||
      cluster.databaseId !== databaseId
    )
      return
    const minutes = Math.round(this.waitLimitMs / 60_000)
    let notConnected: string | undefined
    try {
      const api = this.digitalOcean(cluster.account)
      const database = await api.database(databaseId)
      if (this.stopped) return
      if (database.status === 'online' && database.connection != null) {
        try {
          await this.connect(api, cluster, database.connection)
          return
        } catch (error) {
          if (this.stopped || isTlsFailure(error)) throw error
          notConnected = (error as Error).message
          this.log(`Connecting ${cluster.name}: ${notConnected}; trying again`)
        }
      }
    } catch (error) {
      if (this.stopped) return
      if (!isTransient(error)) {
        await this.fail(cluster, (error as Error).message)
        return
      }
      this.log(
        `Waiting for ${cluster.name}: ${(error as Error).message}; trying again`,
      )
    }
    if (this.now() - cluster.createdAt >= this.waitLimitMs) {
      await this.fail(
        cluster,
        notConnected != null
          ? `${cluster.name} is online but could not be connected after ${minutes} minutes: ${notConnected}; the cluster is left in your DigitalOcean account`
          : `${cluster.name} is still not online after ${minutes} minutes; the cluster is left in your DigitalOcean account`,
      )
      return
    }
    this.wait(databaseId, this.pollMs)
  }

  private async fail(
    cluster: ProvisionedCluster,
    error: string,
  ): Promise<void> {
    this.log(`Creating ${cluster.name} failed: ${error}`)
    await this.config.save(localOperator, {
      ...cluster,
      state: 'failed',
      error,
    })
  }

  /** Online: the firewall, the connection (its CA only when TLS needs it), then connect. */
  private async connect(
    api: DigitalOcean,
    cluster: ProvisionedCluster,
    connection: { host: string; port: number; user: string; password: string },
  ): Promise<void> {
    const address = await this.publicAddress()
    await api.databaseFirewall(cluster.databaseId, [address])
    const url = `https://${connection.host}:${connection.port}`
    const tried: OpenSearchConnection = {
      url,
      username: connection.user,
      password: connection.password,
    }
    let caCertificate: string | undefined
    try {
      await this.info(tried)
    } catch (error) {
      if (!isTlsFailure(error)) throw error
      caCertificate = await api.databaseCa(cluster.databaseId)
      if (caCertificate == null) throw error
      await this.info({ ...tried, caCertificate })
    }
    if (this.stopped) return
    await this.config.save(
      localOperator,
      {
        ...withoutError(cluster),
        state: 'online',
        trustedAddress: address,
        url,
      },
      {
        store: 'opensearch',
        url,
        username: connection.user,
        password: connection.password,
        caCertificate: caCertificate ?? null,
      },
    )
    this.log(
      `${cluster.name} is online at ${connection.host}, trusting ${address}; connecting`,
    )
  }

  private async info(connection: OpenSearchConnection): Promise<void> {
    const client = new OpenSearchClient(connection, {
      ...this.config.client,
      allowHttp: this.config.testEndpoints,
    })
    try {
      await client.info()
    } finally {
      await client.destroy()
    }
  }

  /** The master's public IPv4 address, as an ipify-style URL answers it. */
  private async publicAddress(): Promise<string> {
    const configured = this.config.testEndpoints
      ? this.config.setting().endpoints?.publicAddressUrl
      : undefined
    const url = configured ?? PUBLIC_ADDRESS_URL
    const response = await (this.config.fetch ?? fetch)(url, {
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok)
      throw new Error(
        `The master's public address: ${url} answered ${response.status}`,
      )
    const address = (await response.text()).trim()
    if (!isIPv4(address))
      throw new Error(
        `The master's public address: ${url} answered ${JSON.stringify(address.slice(0, 64))}, not an IPv4 address`,
      )
    return address
  }

  /** At master start: resumes the wait of a cluster being created, re-firewalls an online one. */
  resume(): void {
    const cluster = this.config.setting().provisioned
    if (cluster?.state === 'creating') this.wait(cluster.databaseId, 0)
    else if (cluster?.state === 'online')
      this.tick().catch((error: Error) => {
        this.log(`The OpenSearch cluster's trusted address: ${error.message}`)
      })
  }

  /** Hourly: an online cluster's firewall follows a changed public address. */
  async tick(): Promise<void> {
    await this.serial(async () => {
      if (this.stopped) return
      const cluster = this.config.setting().provisioned
      if (cluster?.state !== 'online') return
      try {
        const address = await this.publicAddress()
        if (address === cluster.trustedAddress || this.stopped) return
        await this.digitalOcean(cluster.account).databaseFirewall(
          cluster.databaseId,
          [address],
        )
        await this.config.save(localOperator, {
          ...cluster,
          trustedAddress: address,
        })
        this.log(
          `${cluster.name} now trusts the master's new address ${address}`,
        )
      } catch (error) {
        this.log(
          `Updating ${cluster.name}'s trusted address failed: ${(error as Error).message}`,
        )
      }
    })
  }

  /** `DELETE …/opensearch/provisioned`: deletes a cluster Mason created. */
  async delete(actor: Actor, body: unknown): Promise<void> {
    this.admin(actor)
    const confirm = ((body ?? {}) as { confirm?: unknown }).confirm
    await this.serial(async () => {
      const value = this.config.setting()
      const cluster = value.provisioned
      if (cluster == null)
        throw new ProvisionRefused(
          'No cluster was created on DigitalOcean',
          404,
        )
      if (confirm !== cluster.name)
        throw new ProvisionRefused(
          `Type the cluster's name, ${cluster.name}, to delete it`,
          400,
        )
      const connected = cluster.url != null && value.url === cluster.url
      if (connected && value.store === 'opensearch')
        throw new ProvisionRefused(
          "Disconnect first: the cluster's records are deleted with it",
          409,
        )
      // The account first: refused, the wait under way goes on.
      const api =
        cluster.databaseId === ''
          ? undefined
          : this.digitalOcean(cluster.account)
      this.endWait()
      if (api != null) await api.deleteDatabase(cluster.databaseId)
      await this.config.save(
        actor,
        null,
        connected
          ? { url: null, username: null, password: null, caCertificate: null }
          : {},
      )
      this.config.audit?.(actor, 'logs.cluster.delete', cluster.name)
      this.log(`Deleted the Managed OpenSearch cluster ${cluster.name}`)
    })
  }

  /** Waits for the operations under way. */
  async idle(): Promise<void> {
    for (;;) {
      const chain = this.chain
      await chain
      if (chain === this.chain) return
    }
  }

  /** Ends the wait; work under way finishes first. */
  async stop(): Promise<void> {
    this.stopped = true
    this.endWait()
    await this.chain
  }
}
