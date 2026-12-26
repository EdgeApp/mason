/**
 * masond's loopback relay for devices shaped through a UDM conditioner. The
 * engine's `setTrafficShape`/`resetTrafficShape` calls for such a device
 * (`relayCalls` in testDevicesConfig.ts) come here with masond's bearer
 * token; the relay names the device by its Wi-Fi address and sends the
 * conditioner a `merge` shape signed with this node's derived key, so no
 * other device's shape is touched. It records what it shaped in
 * `<data>/test-devices/shaped.json`, resets it when the lease ends (also
 * when the engine crashed or masond was down), and never holds the root key.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { conditionerCall, ConditionerError } from '../conditioner/client.js'
import type {
  DiscoveredDevice,
  PushedConditioner,
} from '../shared/api/testDevices.js'
import type { EngineEvent } from './engine.js'
import { testDevicesDir } from './testDevicesSeed.js'
import { writeAtomic, type RelayEndpoint } from './testDevicesConfig.js'
import { requestPath } from '../master/relay/requestPath.js'

/** The most a set's body may be. */
const BODY_MAX = 16 * 1024
const NUMBERS = ['mbit', 'lossPct', 'latencyMs', 'jitterMs'] as const
/** The engine's direction words, and the conditioner's side for each. */
const SIDES: Record<string, string> = {
  download: 'down',
  upload: 'up',
  both: 'both',
}
const ROUTE = /^\/conditioners\/(\d+)\/devices\/([^/]+)\/shape$/

/** `<data>/test-devices/shaped.json`: what the relay shaped, by device. */
export interface ShapedRecord {
  /** The IPs a set shaped and no reset has cleared yet. */
  shapedIps: Record<string, string[]>
  /** The MAC the gateway lists the device under, learned at its first set in a lease. */
  gatewayMac: Record<string, string>
  /** The conditioner each recorded device was shaped through. */
  conditioners: Record<string, number>
}

/** A refusal the engine's call gets, with its status and words. */
class RelayRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** One signed request to a conditioner (`conditionerCall`), replaceable in tests. */
export type ConditionerCall = (options: {
  address: string
  certHash: string
  method: string
  path: string
  body?: unknown
  key: Buffer
  keyId: string
}) => Promise<unknown>

export interface ConditionerRelayOptions {
  /** The node's data directory. */
  dir: string
  /** The conditioners the last push named, by id (`conditioners.json`). */
  credentials: () => Record<string, PushedConditioner>
  /** The engine's device as discovery lists it now, with its address and preparation. */
  device: (id: string) => Promise<DiscoveredDevice | undefined>
  /**
   * An Android phone as the engine lists it once it has read its Wi-Fi
   * address and MAC again now (`TestDevicesNode.addressNow`); it throws when
   * the engine could not. Absent, nothing is read again at a set.
   */
  addressNow?: (id: string) => Promise<DiscoveredDevice>
  /** The devices the engine's own leases hold (`GET /v1/leases`), or undefined when it did not answer 200. */
  leases: () => Promise<string[] | undefined>
  /**
   * The devices the engine's started leases hold now, not its reservations
   * that have not begun (`GET /v1/leases`, state `active`), or undefined
   * when it did not answer 200. For a lease end whose event does not say
   * the lease had begun (`leaseStarted`), this tells a reservation's end
   * (cancelled or missed) on a device another lease holds. Absent, every
   * lease end resets.
   */
  activeLeases?: () => Promise<string[] | undefined>
  /** Whether the engine runs, not stopping or restarting; a lease end it publishes otherwise is left to its next READY. */
  engineRunning?: () => boolean
  /**
   * The conditioners it has addresses shaped on changed (`shapedOn`): the
   * node reports them, so the master keeps their credentials and its key
   * there until they are cleared.
   */
  changed?: () => void
  call?: ConditionerCall
  log: (line: string) => void
}

/** The set values the engine filled: four numbers ≥ 0 and a direction. */
export function shapeValues(raw: unknown): {
  mbit: number
  lossPct: number
  latencyMs: number
  jitterMs: number
  direction: string
} {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw))
    throw new RelayRefusal(400, 'Expected a JSON object')
  const value = raw as Record<string, unknown>
  for (const name of NUMBERS) {
    const number = value[name]
    if (typeof number !== 'number' || !Number.isFinite(number) || number < 0)
      throw new RelayRefusal(400, `${name} must be a number, 0 or more`)
  }
  if (typeof value.direction !== 'string' || SIDES[value.direction] == null)
    throw new RelayRefusal(400, 'direction must be download, upload or both')
  return {
    mbit: value.mbit as number,
    lossPct: value.lossPct as number,
    latencyMs: value.latencyMs as number,
    jitterMs: value.jitterMs as number,
    direction: value.direction,
  }
}

/** Whether two strings are equal, in time that does not depend on where they differ. */
function sameSecret(a: string, b: string): boolean {
  const digest = (text: string): Buffer =>
    createHash('sha256').update(text).digest()
  return timingSafeEqual(digest(a), digest(b))
}

/**
 * Whether a gateway warning names `ip` itself: 10.10.6.2 is not in a
 * warning about 10.10.6.25.
 */
export function mentionsIp(warning: string, ip: string): boolean {
  const escaped = ip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![\\d.])${escaped}(?![\\d]|\\.\\d)`).test(warning)
}

const emptyRecord = (): ShapedRecord => ({
  shapedIps: {},
  gatewayMac: {},
  conditioners: {},
})

export class ConditionerRelay {
  /** This start's bearer token, which `shaping.json` carries as `CONDITIONER_RELAY`. */
  readonly token = randomBytes(32).toString('base64url')
  private server: Server | undefined
  private listening: RelayEndpoint | undefined
  /** Each device's work, one at a time. */
  private readonly queues = new Map<string, Promise<unknown>>()
  private record: ShapedRecord
  /** masond is stopping: lease ends are left to the next start (`stopping`). */
  private ending = false
  /** When each device was last sent a shape (`Date.now()`), this start. */
  private readonly shapedAt = new Map<string, number>()

  /** `shapedOn` as last saved, joined. */
  private saved: string

  constructor(private readonly options: ConditionerRelayOptions) {
    this.record = this.read()
    this.saved = this.shapedOn().join(',')
  }

  /** `<data>/test-devices/shaped.json`. */
  get file(): string {
    return path.join(testDevicesDir(this.options.dir), 'shaped.json')
  }

  /** The port and token, once it listens. */
  get endpoint(): RelayEndpoint | undefined {
    return this.listening
  }

  /** What the relay shaped, as recorded. */
  shaped(): ShapedRecord {
    return structuredClone(this.record)
  }

  private read(): ShapedRecord {
    if (!existsSync(this.file)) return emptyRecord()
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as ShapedRecord
      return {
        shapedIps: raw.shapedIps ?? {},
        gatewayMac: raw.gatewayMac ?? {},
        conditioners: raw.conditioners ?? {},
      }
    } catch (error) {
      this.options.log(
        `conditioner relay: ${this.file} is not readable; starting empty: ${(error as Error).message}`,
      )
      return emptyRecord()
    }
  }

  /**
   * The conditioners it still has addresses shaped on, which the node's
   * reports carry: the master keeps pushing their credentials and keeps
   * this node's key allowed there until they are cleared, even after a
   * device's shaping moved off one mid-lease.
   */
  shapedOn(): number[] {
    return [
      ...new Set(
        Object.entries(this.record.shapedIps).flatMap(([device, ips]) => {
          const id = this.record.conditioners[device]
          return ips.length > 0 && id != null ? [id] : []
        }),
      ),
    ].sort((a, b) => a - b)
  }

  private save(): void {
    const before = this.saved
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    writeAtomic(this.file, JSON.stringify(this.record) + '\n')
    this.saved = this.shapedOn().join(',')
    if (this.saved !== before) this.options.changed?.()
  }

  /** Listens on `127.0.0.1`, on a port of its own. */
  async listen(): Promise<RelayEndpoint> {
    const server = createServer((req, res) => {
      this.handle(req, res)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    this.server = server
    this.listening = {
      port: (server.address() as AddressInfo).port,
      token: this.token,
    }
    return this.listening
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (server == null) return
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  }

  /** Runs one device's work after the work before it. */
  private async queued<T>(device: string, run: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(device) ?? Promise.resolve()
    const next = previous.then(run, run)
    const settled = next.catch(() => undefined)
    this.queues.set(device, settled)
    try {
      return await next
    } finally {
      if (this.queues.get(device) === settled) this.queues.delete(device)
    }
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const answer = (status: number, text: string): void => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(text)
    }
    const auth = req.headers.authorization ?? ''
    if (!auth.startsWith('Bearer ') || !sameSecret(auth.slice(7), this.token)) {
      req.resume()
      answer(401, 'The relay needs its bearer token')
      return
    }
    const match = ROUTE.exec(requestPath(req))
    if (match == null || (req.method !== 'POST' && req.method !== 'DELETE')) {
      req.resume()
      answer(404, `No route ${req.method} ${req.url}`)
      return
    }
    const conditioner = Number(match[1])
    let device: string
    try {
      device = decodeURIComponent(match[2]!)
    } catch {
      req.resume()
      answer(400, 'The device id is not URL-encoded')
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= BODY_MAX) chunks.push(chunk)
    })
    req.on('end', () => {
      void (async (): Promise<void> => {
        try {
          if (size > BODY_MAX)
            throw new RelayRefusal(413, 'The body is too large')
          if (req.method === 'DELETE') {
            if (this.paused()) {
              // The engine's session-end cleanup as masond or the engine
              // stops: a lease it restores keeps its shape, and the next
              // READY resets one that ended (`startReset`).
              this.options.log(
                `conditioner relay: ${device} is left shaped through the engine's stop (reset); its next start resets it unless its lease is restored`,
              )
              answer(200, 'left shaped through the stop')
              return
            }
            await this.queued(device, async () => {
              await this.reset(device, conditioner, false)
            })
            answer(200, 'reset')
            return
          }
          let body: unknown
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          } catch {
            throw new RelayRefusal(400, 'The body is not JSON')
          }
          const values = shapeValues(body)
          const ip = await this.queued(
            device,
            async () => await this.set(device, conditioner, values),
          )
          answer(200, `shaped ${ip}`)
        } catch (error) {
          if (error instanceof RelayRefusal) answer(error.status, error.message)
          else answer(502, (error as Error)?.message ?? String(error))
        }
      })()
    })
  }

  private credentials(conditioner: number): PushedConditioner {
    const found = this.options.credentials()[String(conditioner)]
    if (found == null)
      throw new RelayRefusal(
        409,
        `conditioner ${conditioner} is not paired for this node`,
      )
    return found
  }

  /** One request to the conditioner, signed with this node's key. */
  private async send(
    credentials: PushedConditioner,
    method: string,
    requestPath: string,
    body?: unknown,
  ): Promise<unknown> {
    const call = this.options.call ?? conditionerCall
    const host = credentials.host.includes(':')
      ? `[${credentials.host}]`
      : credentials.host
    try {
      return await call({
        address: `${host}:${credentials.port}`,
        certHash: credentials.certHash,
        method,
        path: requestPath,
        ...(body === undefined ? {} : { body }),
        key: Buffer.from(credentials.key, 'base64url'),
        keyId: credentials.keyId,
      })
    } catch (error) {
      const why =
        error instanceof ConditionerError
          ? error.message
          : ((error as { cause?: Error })?.cause?.message ??
            (error as Error)?.message ??
            String(error))
      throw new RelayRefusal(502, `The conditioner refused or failed: ${why}`)
    }
  }

  /**
   * Shapes a device's address with `merge`: the gateway's own entry for it
   * (by the IPv4 address discovery read at the first set in a lease, by
   * the MAC it learned then at a later one), else the discovered address.
   * An Android phone's address and MAC are read again first (`addressNow`):
   * when they changed, the new address is shaped only if the gateway lists
   * the new MAC or address, and otherwise nothing is.
   */
  private async set(
    device: string,
    conditioner: number,
    values: ReturnType<typeof shapeValues>,
  ): Promise<string> {
    const credentials = this.credentials(conditioner)
    await this.leaveConditioner(device, conditioner)
    const found = await this.options.device(device)
    const fresh = await this.readNow(device, found, credentials)
    const discovered = found?.address?.ipv4
    if (fresh == null && (discovered == null || discovered === ''))
      throw new RelayRefusal(
        409,
        `no address known for ${device}: ${found == null ? 'the engine does not list it' : (found.prep?.reason ?? 'its Wi-Fi address has not been read')}`,
      )
    const listed = (await this.send(credentials, 'GET', '/v1/devices')) as {
      devices?: Array<{ mac?: unknown; ip?: unknown }>
    } | null
    const entries = (listed?.devices ?? []).flatMap((entry) =>
      typeof entry.mac === 'string' && typeof entry.ip === 'string'
        ? [{ mac: entry.mac.toLowerCase(), ip: entry.ip }]
        : [],
    )
    const known = this.record.gatewayMac[device]
    let ip: string
    let learned: string | undefined
    if (fresh != null && this.moved(fresh, found, known, entries)) {
      // The phone's own read differs from what it was prepared with or
      // the MAC this lease learned: it joined another network. Only the
      // gateway's listing of its new MAC or address shows that network is
      // this conditioner's; a stale entry for the old MAC never counts.
      const entry =
        (fresh.mac == null
          ? undefined
          : entries.find((candidate) => candidate.mac === fresh.mac)) ??
        entries.find((candidate) => candidate.ip === fresh.ipv4)
      if (entry == null) {
        const was =
          discovered != null && discovered !== '' && discovered !== fresh.ipv4
            ? `, not ${discovered}`
            : known != null && fresh.mac != null && known !== fresh.mac
              ? `, not under the MAC ${known} it was shaped under`
              : ''
        await this.clearShaped(device, credentials)
        throw new RelayRefusal(
          409,
          `${device} is no longer on the network it was prepared on: it is at ${fresh.ipv4}${fresh.mac == null ? '' : ` (MAC ${fresh.mac})`} now${was}, and the conditioner's gateway does not list it. Nothing was shaped`,
        )
      }
      this.options.log(
        `conditioner relay: ${device} moved to ${fresh.ipv4}${fresh.mac == null ? '' : ` (MAC ${fresh.mac})`}, which the gateway lists; shaping it there`,
      )
      ip = fresh.ipv4
      learned = entry.mac
    } else {
      const address = fresh?.ipv4 ?? discovered!
      const entry =
        known != null
          ? entries.find((candidate) => candidate.mac === known)
          : entries.find((candidate) => candidate.ip === address)
      if (known != null && entry == null) {
        // The phone left the network or joined another SSID (a new MAC, a
        // new address): its prepared address may be another device's by
        // now, so nothing is shaped, and what this lease shaped is cleared.
        await this.clearShaped(device, credentials)
        throw new RelayRefusal(
          409,
          `${device} is no longer at the address it was prepared with (${address}): the gateway lists nothing under its MAC ${known}; it left the network or changed SSID. Nothing was shaped`,
        )
      }
      ip = fresh?.ipv4 ?? entry?.ip ?? address
      learned = known == null ? entry?.mac : undefined
    }
    const previous = (this.record.shapedIps[device] ?? []).filter(
      (old) => old !== ip,
    )
    const answer = (await this.send(credentials, 'POST', '/v1/shape', {
      merge: true,
      shapes: [
        ...previous.map((old) => ({ ip: old })),
        {
          ip,
          direction: SIDES[values.direction],
          mbit: values.mbit,
          latencyMs: values.latencyMs,
          jitterMs: values.jitterMs,
          lossPct: values.lossPct,
        },
      ],
    })) as { warnings?: unknown; applied?: unknown } | null
    this.shapedAt.set(device, Date.now())
    // The old addresses were cleared whatever the warnings say. The new one
    // is recorded whenever the gateway applied it, warnings or not, so the
    // lease's end clears it.
    const applied =
      Array.isArray(answer?.applied) &&
      answer.applied.some(
        (shape) =>
          shape != null &&
          typeof shape === 'object' &&
          (shape as { ip?: unknown }).ip === ip,
      )
    this.record.shapedIps[device] = applied ? [ip] : []
    this.record.conditioners[device] = conditioner
    if (learned != null) this.record.gatewayMac[device] = learned
    const warnings = Array.isArray(answer?.warnings)
      ? answer.warnings.filter(
          (warning): warning is string =>
            typeof warning === 'string' && mentionsIp(warning, ip),
        )
      : []
    if (warnings.length > 0) {
      this.save()
      throw new RelayRefusal(
        409,
        `The conditioner did not shape ${ip}: ${warnings.join('; ')}`,
      )
    }
    this.record.shapedIps[device] = [ip]
    this.save()
    return ip
  }

  /**
   * An Android phone's Wi-Fi address and MAC read again now; undefined for
   * any other device, or with no `addressNow`. A phone with no address now
   * fails closed: what this lease shaped is cleared, and nothing is shaped.
   */
  private async readNow(
    device: string,
    found: DiscoveredDevice | undefined,
    credentials: PushedConditioner,
  ): Promise<{ ipv4: string; mac?: string } | undefined> {
    if (found?.platform !== 'android' || this.options.addressNow == null)
      return undefined
    let now: DiscoveredDevice
    try {
      now = await this.options.addressNow(device)
    } catch (error) {
      throw new RelayRefusal(
        409,
        `could not read ${device}'s Wi-Fi address now: ${(error as Error)?.message ?? String(error)}. Nothing was shaped`,
      )
    }
    const ipv4 = now.address?.ipv4
    if (ipv4 == null || ipv4 === '') {
      await this.clearShaped(device, credentials)
      throw new RelayRefusal(
        409,
        `${device} is no longer on the network it was prepared on: it has no Wi-Fi address now (${now.prep?.reason ?? 'none was read'}). Nothing was shaped`,
      )
    }
    const mac = now.address?.mac?.toLowerCase()
    return mac == null || mac === '' ? { ipv4 } : { ipv4, mac }
  }

  /**
   * Whether an Android phone's fresh read shows it on another network than
   * the one it was prepared on: another address than discovery's, another
   * MAC than discovery's or the one this lease learned, or, with no MAC
   * read, the learned MAC listed at another address.
   */
  private moved(
    fresh: { ipv4: string; mac?: string },
    found: DiscoveredDevice | undefined,
    known: string | undefined,
    entries: Array<{ mac: string; ip: string }>,
  ): boolean {
    if (fresh.ipv4 !== found?.address?.ipv4) return true
    const prepared = found.address.mac?.toLowerCase()
    if (fresh.mac != null)
      return (
        (prepared != null && prepared !== '' && prepared !== fresh.mac) ||
        (known != null && known !== fresh.mac)
      )
    if (known == null) return false
    const listed = entries.find((candidate) => candidate.mac === known)
    return listed != null && listed.ip !== fresh.ipv4
  }

  /**
   * A device recorded under another conditioner than this set's (a push
   * moved its shaping mid-lease): what it shaped there is cleared there,
   * signed with that conditioner's key, and the MAC learned from that
   * gateway is dropped, so the new one looks the device up afresh. A clear
   * that fails fails the set and keeps the record, for the lease's end to
   * try again; a conditioner this node no longer has a key for cannot be
   * cleared, and is only logged.
   */
  private async leaveConditioner(
    device: string,
    conditioner: number,
  ): Promise<void> {
    const old = this.record.conditioners[device]
    if (old == null || old === conditioner) return
    const ips = this.record.shapedIps[device] ?? []
    if (ips.length > 0) {
      const credentials = this.options.credentials()[String(old)]
      if (credentials == null)
        this.options.log(
          `conditioner relay: ${device} moved to conditioner ${conditioner}; ${ips.join(', ')} stays shaped on conditioner ${old}, which this node has no key for now`,
        )
      else
        await this.send(credentials, 'POST', '/v1/shape', {
          merge: true,
          shapes: ips.map((ip) => ({ ip })),
        })
    }
    delete this.record.shapedIps[device]
    delete this.record.gatewayMac[device]
    delete this.record.conditioners[device]
    this.save()
  }

  /** Clears the addresses a set shaped for a device in this lease, keeping its learned MAC. */
  private async clearShaped(
    device: string,
    credentials: PushedConditioner,
  ): Promise<void> {
    const ips = this.record.shapedIps[device] ?? []
    if (ips.length === 0) return
    await this.send(credentials, 'POST', '/v1/shape', {
      merge: true,
      shapes: ips.map((ip) => ({ ip })),
    })
    this.record.shapedIps[device] = []
    this.save()
  }

  /**
   * Clears what the relay shaped for a device: one signed `merge` with a
   * bare `{ip}` for each recorded IP. `forget` (the lease ended) drops the
   * device's record whole, its learned MAC with it.
   */
  private async reset(
    device: string,
    conditioner: number | undefined,
    forget: boolean,
  ): Promise<void> {
    const ips = this.record.shapedIps[device] ?? []
    if (ips.length > 0) {
      const id = this.record.conditioners[device] ?? conditioner
      if (id == null)
        throw new RelayRefusal(409, `${device} has no conditioner`)
      await this.send(this.credentials(id), 'POST', '/v1/shape', {
        merge: true,
        shapes: ips.map((ip) => ({ ip })),
      })
    }
    if (forget) {
      delete this.record.shapedIps[device]
      delete this.record.gatewayMac[device]
      delete this.record.conditioners[device]
    } else if (ips.length > 0) this.record.shapedIps[device] = []
    this.save()
  }

  /**
   * Resets a recorded device whose lease ended, logging a failure. Given
   * when the lease ended, it skips a device shaped after that: the next
   * holder's lease shaped it before the reset's turn came.
   */
  private async endLease(
    device: string,
    why: string,
    endedAt?: number,
  ): Promise<void> {
    if (!this.recorded(device)) return
    try {
      const done = await this.queued(device, async () => {
        if (
          endedAt != null &&
          (this.shapedAt.get(device) ?? -Infinity) > endedAt
        ) {
          this.options.log(
            `conditioner relay: ${device} keeps its shape (${why}): the next lease shaped it after this one ended`,
          )
          return false
        }
        await this.reset(device, undefined, true)
        return true
      })
      if (done) this.options.log(`conditioner relay: reset ${device} (${why})`)
    } catch (error) {
      this.options.log(
        `conditioner relay: could not reset ${device} (${why}): ${(error as Error).message}`,
      )
    }
  }

  private recorded(device: string): boolean {
    return (
      this.record.shapedIps[device] != null ||
      this.record.gatewayMac[device] != null ||
      this.record.conditioners[device] != null
    )
  }

  /**
   * masond is stopping: a lease end the engine publishes from here on,
   * and its session-end reset (its stop ends or suspends leases it may
   * restore at the next start), resets nothing; the next start's READY resets each device no restored
   * lease holds (`startReset`).
   */
  stopping(): void {
    this.ending = true
  }

  /** Whether masond or the engine is stopping or restarting: resets wait for the next READY. */
  private paused(): boolean {
    return this.ending || this.options.engineRunning?.() === false
  }

  /**
   * An engine event: a lease's end resets its device, so a crash never
   * leaves it shaped. Not while masond or the engine is stopping or
   * restarting: a lease the engine restores keeps its shape, and one that
   * ended is reset at the next READY.
   */
  onEvent(event: EngineEvent): void {
    if (event.type !== 'lease.released' && event.type !== 'lease.expired')
      return
    if (event.device == null) return
    const device = this.recorded(event.device)
      ? event.device
      : event.device.split('@')[0]!
    if (!this.recorded(device)) return
    if (this.paused()) {
      this.options.log(
        `conditioner relay: ${device} is left shaped through the engine's stop (${event.type}); its next start resets it unless its lease is restored`,
      )
      return
    }
    void this.leaseEnded(device, event)
  }

  /**
   * Resets a device a lease-end event names. The end of a lease that had
   * begun (`leaseStarted`) always resets it, even when the next holder's
   * lease is already active: that lease starts unshaped. Otherwise, unless
   * a started lease still holds it: the hub also publishes `lease.released`
   * for a reservation cancelled before it began and `lease.expired` for
   * one missed, while another holder's lease on the device runs shaped. A
   * listing that does not answer resets it, as the event is a lease's end.
   */
  private async leaseEnded(device: string, event: EngineEvent): Promise<void> {
    const why = event.type
    const time = event.time == null ? NaN : Date.parse(event.time)
    const endedAt = Number.isNaN(time) ? undefined : time
    if (event.leaseStarted === true) {
      await this.endLease(device, why, endedAt)
      return
    }
    let active: string[] | undefined
    try {
      active = await this.options.activeLeases?.()
    } catch {
      active = undefined
    }
    if (
      active?.some(
        (leased) => leased === device || leased.split('@')[0] === device,
      ) === true
    ) {
      this.options.log(
        `conditioner relay: ${device} keeps its shape (${why}): a started lease still holds it, so another lease or reservation on it ended`,
      )
      return
    }
    await this.endLease(device, why, endedAt)
  }

  /**
   * A push was applied: its credentials may be back for a conditioner whose
   * reset failed (a device's shaping moved off it mid-lease before the
   * master knew the relay still had it shaped there), so each recorded
   * device no lease holds is reset again. Not while masond or the engine is
   * stopping or restarting: the next READY does it.
   */
  async retry(): Promise<void> {
    if (this.paused()) return
    await this.startReset()
  }

  /**
   * At the engine's READY: every recorded device that no lease of the
   * engine's holds (its lease expired while masond was down) is reset. A
   * listing that does not answer resets nothing: clearing a running lease's
   * shape is the worse error.
   */
  async startReset(): Promise<void> {
    const devices = [
      ...new Set([
        ...Object.keys(this.record.shapedIps),
        ...Object.keys(this.record.gatewayMac),
        ...Object.keys(this.record.conditioners),
      ]),
    ]
    if (devices.length === 0) return
    let leased: string[] | undefined
    try {
      leased = await this.options.leases()
    } catch {
      leased = undefined
    }
    if (leased == null) {
      this.options.log(
        'conditioner relay: the engine did not list its leases; nothing was reset, and it is tried again at its next READY',
      )
      return
    }
    const held = new Set(leased.map((device) => device.split('@')[0]!))
    for (const device of devices)
      if (!held.has(device) && !leased.includes(device))
        await this.endLease(device, 'its lease ended while masond was down')
  }
}
