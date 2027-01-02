import type { Duplex } from 'node:stream'
import type { ConnectionOptions } from 'node:tls'
import { openTunnel, type GatewayAccess } from '../../link/sshGateway.js'
import {
  MachineFailed,
  ProviderError,
  type CloudProvider,
  type MachineSpec,
  type ProviderMachine,
  type ProviderSnapshot,
  type SizeFacts,
} from './digitalocean.js'

/**
 * NoMac Macs for pools. A machine is a NoMac session: created with an
 * idempotency key, the master's SSH key and limits from its pool; once the
 * Mac is ready its first-boot script runs as a NoMac job; and the link
 * reaches its worker through NoMac's SSH gateway. A NoMac Mac is never
 * snapshotted: retiring it stops the session.
 *
 * Every start is a new Mac, up to the most its account runs at once, which
 * NoMac says (`CloudAccounts.mostMacs`). Past that, or with no Mac free, the
 * start is a capacity failure, and the pool tries again later.
 */

interface Session {
  id: string
  state: 'queued' | 'provisioning' | 'ready' | 'stopping' | 'stopped' | 'failed'
  failure_code?: string
  cleanup_confirmed?: boolean
}

interface Job {
  id: string
  state: string
  exit_code?: number | null
  stdout?: string
  stderr?: string
}

export interface NoMacOptions {
  api?: string
  fetch?: typeof fetch
  /** The master's NoMac SSH key pair, OpenSSH format. */
  sshKey: () => { privateKey: string; publicKey: string }
  /** TLS options for the gateway (a test CA). */
  gatewayTls?: Pick<ConnectionOptions, 'ca'>
  wait?: (ms: number) => Promise<void>
  /** Whether the master is ending, and a stop waits no longer. */
  ending?: () => boolean
}

export const NOMAC_LINK_PORT = 9310

/** Tries of one start whose answer was lost (a timeout, an outage) before it fails. */
const START_ATTEMPTS = 3
/** What a Mac's spend cap allows over the price of its hours, in percent. */
const SPEND_ROOM = 10
/** How long a start waits for the price. */
const PRICE_WAIT_MS = 10_000

/**
 * NoMac's answers that it has no Mac for the account now: it runs its most,
 * too many starts wait already, or none was free in time.
 */
const capacityCodes = new Set([
  'session_limit_reached',
  'queue_full',
  'queue_expired',
  'capacity_unavailable',
])

export class NoMac implements CloudProvider {
  /** NoMac Macs keep no snapshots. */
  readonly supportsSnapshots = false
  /** First-boot scripts not yet run, and their jobs, by session. */
  private readonly setups = new Map<
    string,
    { script: string; job?: string; done?: boolean }
  >()
  private rate: number | undefined
  /** The price an hour that NoMac last gave, in millionths of a dollar. */
  private offered: number | undefined

  constructor(
    private readonly key: string,
    private readonly options: NoMacOptions,
  ) {}

  /** Waits, as a test may shorten. */
  private async pause(ms: number): Promise<void> {
    await (
      this.options.wait ??
      ((time: number): Promise<void> =>
        new Promise((resolve) => setTimeout(resolve, time)))
    )(ms)
  }

  private get api(): string {
    return this.options.api ?? 'https://nomac.app/api/v1'
  }

  private async call<T>(
    method: string,
    route: string,
    body?: unknown,
    idempotencyKey?: string,
    timeoutMs = 60_000,
  ): Promise<T> {
    let response: Response
    try {
      response = await (this.options.fetch ?? fetch)(`${this.api}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.key}`,
          Accept: 'application/json',
          ...(body == null ? {} : { 'Content-Type': 'application/json' }),
          ...(idempotencyKey == null
            ? {}
            : { 'Idempotency-Key': idempotencyKey }),
        },
        ...(body == null ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw new ProviderError(
        `NoMac is unreachable: ${(error as Error).message}`,
        'unavailable',
      )
    }
    const text = await response.text()
    let parsed: Record<string, unknown> = {}
    try {
      parsed = text === '' ? {} : (JSON.parse(text) as Record<string, unknown>)
    } catch {
      // An error page; the status says enough.
    }
    if (response.ok) return parsed as T
    const error = (parsed.error ?? {}) as { code?: string; message?: string }
    const message =
      `NoMac ${method} ${route.split('?')[0]}: ${response.status} ${error.message ?? error.code ?? ''}`.trim()
    if (error.code != null && capacityCodes.has(error.code))
      throw new ProviderError(message, 'capacity', error.code)
    if (error.code === 'drive_limit_reached')
      throw new ProviderError(message, 'other', error.code)
    if (response.status === 402)
      throw new ProviderError(
        `${message}: add credit to the NoMac account`,
        'quota',
      )
    if (response.status === 401 || response.status === 403)
      throw new ProviderError(message, 'auth')
    if (response.status === 404) throw new ProviderError(message, 'missing')
    if (response.status === 429) throw new ProviderError(message, 'rate')
    if (response.status >= 500) throw new ProviderError(message, 'unavailable')
    throw new ProviderError(message, 'other')
  }

  private machine(session: Session, ready: boolean): ProviderMachine {
    return {
      id: session.id,
      name: session.id,
      status:
        ready && session.state === 'ready'
          ? 'active'
          : session.state === 'stopped' || session.state === 'failed'
            ? 'off'
            : 'new',
      tags: [],
      ...(ready && session.state === 'ready'
        ? { address: `nomac:${session.id}`, port: NOMAC_LINK_PORT }
        : {}),
    }
  }

  /**
   * Starts a Mac on the account's default drive, or one NoMac makes while
   * another Mac has that. With no drive to be had it starts without one, its
   * caches empty, under a key of its own, since NoMac answers a key only for
   * the same body.
   */
  async create(spec: MachineSpec): Promise<ProviderMachine> {
    const limits = spec.limits ?? {}
    // Once for all tries: a repeated key must come with the same body.
    const cap =
      limits.maxSeconds == null
        ? undefined
        : await this.spendCap(limits.maxSeconds)
    // A start whose answer was lost may have made a Mac: ask again with the
    // same key and body, which NoMac answers with that Mac, before giving up.
    const start = async (key: string, drive?: 'none'): Promise<Session> => {
      for (let attempt = 1; ; attempt++)
        try {
          const { session } = await this.call<{ session: Session }>(
            'POST',
            '/mac/sessions',
            {
              public_key: this.options.sshKey().publicKey,
              profile: 'standard',
              limits: {
                ...(limits.maxSeconds == null
                  ? {}
                  : { max_duration_seconds: limits.maxSeconds }),
                ...(limits.idleSeconds == null
                  ? {}
                  : { idle_timeout_seconds: limits.idleSeconds }),
                ...(cap == null ? {} : { spend_cap_microunits: cap }),
              },
              access: { prompts: 'auto', ...(drive == null ? {} : { drive }) },
            },
            key,
          )
          return session
        } catch (error) {
          if (
            !(error instanceof ProviderError && error.kind === 'unavailable') ||
            attempt >= START_ATTEMPTS
          )
            throw error
          await this.pause(attempt * 5000)
        }
    }
    const session = await start(spec.name).catch(async (error: unknown) => {
      if (
        !(error instanceof ProviderError) ||
        error.code !== 'drive_limit_reached'
      )
        throw error
      return await start(`${spec.name}-no-drive`, 'none')
    })
    this.setups.set(session.id, { script: spec.userData })
    return this.machine(session, false)
  }

  /**
   * The session, and once it is ready its first-boot script run as a job: the
   * machine is active only after the script succeeded.
   */
  async get(id: string): Promise<ProviderMachine | undefined> {
    let session: Session
    try {
      session = (
        await this.call<{ session: Session }>('GET', `/mac/sessions/${id}`)
      ).session
    } catch (error) {
      if (error instanceof ProviderError && error.kind === 'missing')
        return undefined
      throw error
    }
    if (session.state === 'failed')
      throw new MachineFailed(
        `NoMac session ${id} failed${session.failure_code == null ? '' : `: ${session.failure_code}`}`,
        session.failure_code != null && capacityCodes.has(session.failure_code)
          ? 'capacity'
          : 'other',
        session.failure_code,
      )
    const setup = this.setups.get(id)
    if (session.state !== 'ready' || setup == null || setup.done === true)
      return this.machine(session, setup?.done === true)
    const job =
      setup.job == null
        ? await this.call<Job>(
            'POST',
            `/mac/sessions/${id}/jobs?wait=50`,
            {
              argv: ['/bin/bash', '-lc', setup.script],
              timeout_seconds: 1800,
            },
            `mason-setup-${id}`,
          )
        : await this.call<Job>('GET', `/mac/sessions/${id}/jobs/${setup.job}`)
    setup.job = job.id
    if (job.exit_code == null) return this.machine(session, false)
    if (job.exit_code !== 0) {
      // install.sh says why on stdout as often as on stderr.
      const output = [job.stderr, job.stdout].find(
        (text) => text != null && text.trim() !== '',
      )
      throw new ProviderError(
        `Setting up NoMac session ${id} ended with exit code ${job.exit_code}${output == null ? '' : `: ${output.trim().split('\n').slice(-3).join(' ')}`}`,
        'setup',
      )
    }
    setup.done = true
    return this.machine(session, true)
  }

  /**
   * NoMac sessions carry no tags, so none is ever another master's or a
   * person's to the master: cleanup at startup leaves NoMac alone.
   */
  async list(): Promise<ProviderMachine[]> {
    return []
  }

  /**
   * Stops the session and waits until NoMac confirms the Mac is wiped: for
   * minutes, so a master that ends leaves the rest to its next start.
   */
  async destroy(id: string): Promise<void> {
    try {
      await this.call('DELETE', `/mac/sessions/${id}`)
    } catch (error) {
      if (error instanceof ProviderError && error.kind === 'missing') return
      throw error
    }
    this.setups.delete(id)
    for (let i = 0; i < 60; i++) {
      const { session } = await this.call<{ session: Session }>(
        'GET',
        `/mac/sessions/${id}`,
      )
      if (session.cleanup_confirmed === true || session.state === 'failed')
        return
      if (this.options.ending?.() === true)
        throw new ProviderError(
          `NoMac session ${id} is stopping as the master ends`,
          'unavailable',
        )
      await this.pause(5000)
    }
    throw new ProviderError(
      `NoMac session ${id} did not confirm its cleanup`,
      'unavailable',
    )
  }

  /** A Mac is stopped, not powered off: retiring it destroys the session. */
  async powerOff(): Promise<void> {}
  async snapshot(): Promise<ProviderSnapshot> {
    throw new ProviderError('NoMac Macs are not snapshotted', 'other')
  }
  async snapshots(): Promise<ProviderSnapshot[]> {
    return []
  }
  async hasSnapshot(): Promise<boolean> {
    return false
  }
  async deleteSnapshot(): Promise<void> {}
  /** A NoMac Mac accepts no inbound connection; its link is the gateway. */
  async firewall(): Promise<void> {}

  /** Reads the account's price into `offered`; an answer without one keeps the last. */
  private async readOffer(timeoutMs?: number): Promise<void> {
    const { credits } = await this.call<{
      credits?: {
        pricing?: { offer?: { rate_microunits_per_hour?: string } }
      }
    }>('GET', '/mac/credits', undefined, undefined, timeoutMs)
    const said = Number(credits?.pricing?.offer?.rate_microunits_per_hour)
    if (Number.isSafeInteger(said) && said > 0) this.offered = said
  }

  /**
   * The most a Mac of these seconds may cost, in millionths of a dollar: its
   * hours at NoMac's price, and a little room. NoMac's own cap is 5 dollars,
   * which ends a Mac before eight hours. Undefined, which leaves NoMac's own,
   * while the price is not known.
   */
  private async spendCap(seconds: number): Promise<string | undefined> {
    try {
      await this.readOffer(PRICE_WAIT_MS)
    } catch {
      // The last price holds; the start itself says what is wrong.
    }
    if (this.offered == null) return undefined
    return String(
      Math.ceil((this.offered * seconds * (100 + SPEND_ROOM)) / 360_000),
    )
  }

  /** NoMac's one size, at the offer's rate. */
  async sizeFacts(): Promise<Map<string, SizeFacts>> {
    await this.readOffer()
    const priceHourly = (this.offered ?? 800_000) / 1_000_000
    this.rate = priceHourly
    return new Map([['standard', { priceHourly }]])
  }

  async priceHourly(): Promise<number> {
    return (
      this.rate ?? (await this.sizeFacts()).get('standard')?.priceHourly ?? 0
    )
  }

  /** A stream to a port on the session's Mac, through NoMac's SSH gateway. */
  async tunnel(id: string, port: number): Promise<Duplex> {
    const access = await this.call<GatewayAccess>(
      'POST',
      `/mac/sessions/${id}/access`,
    )
    return await openTunnel({
      sessionId: id,
      access,
      privateKey: this.options.sshKey().privateKey,
      port,
      ...(this.options.gatewayTls == null
        ? {}
        : { tls: this.options.gatewayTls }),
    })
  }
}
