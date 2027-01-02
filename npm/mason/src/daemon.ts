// Mason: a handle on one daemon process. `connect()` finds the named
// daemon (spawning it when needed, like the Edge CLI's engine), and the
// handle boots devices and attaches to them.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { randomUUID } from 'node:crypto'

import { MasonError, isMasonError } from './errors.js'
import { MasonDevice, anySignal, type RestartOptions } from './device.js'
import {
  currentLease,
  dropLease,
  isEmulatorTarget,
  loadLeases,
  recordLease,
  type LeaseRecord,
} from './leasefile.js'
import { type Holder, joinHolder } from './holder.js'
import { uploadPaths } from './pack.js'
import { ENV_DEVICE, readHubInfo, pidAlive, resolveName } from './runfiles.js'
import {
  SavedAttaches,
  checkScriptText,
  hasScriptText,
  localFiles,
  savedAttach,
  withoutScriptText,
  withRefs,
} from './saved.js'
import { ensureDaemon, waitForExit, type SpawnOptions } from './spawn.js'
import {
  devicePath,
  type DeviceBase,
  isHeaderValue,
  REPLAYED_HEADER,
  sleep,
  Transport,
  urlPrefix,
} from './transport.js'
import type {
  AttachOptions,
  BootOptions,
  CatalogQuery,
  CatalogResult,
  CloudSpec,
  ProviderAccount,
  ProviderApps,
  ProviderSessions,
  ProviderUpload,
  CreateDeviceOptions,
  DaemonEvent,
  DaemonInfo,
  DeviceInfo,
  DeviceMinutes,
  DeviceQuery,
  Envelope,
  HubConfigDevice,
  HubDevicesResult,
  HubStatus,
  Lease,
  LeaseSelector,
  RestartProgress,
  StatusResult,
} from '@edge.app/mason-types/testing'

/** The variable naming a hub to connect to (`host[:port]`, `https://host[:port]`). */
export const ENV_HUB = 'MAESTRO_D_HUB'
/** The bearer token sent to a hub. */
export const ENV_TOKEN = 'MAESTRO_D_TOKEN'
/** A PEM file of trust roots for a hub with a self-signed certificate. */
export const ENV_CA = 'MAESTRO_D_CA'
/** The port a hub address without one uses. */
export const DEFAULT_HUB_PORT = 7433

/** How often a phone's restart is asked after. */
const RESTART_POLL_MS = 2_000
/** How long the engine may be out of reach meanwhile. */
const RESTART_SILENCE_MS = 60_000
/** Bounds the wait: the engine ends every restart sooner. */
const RESTART_WAIT_MS = 13 * 60_000

export interface ConnectOptions extends SpawnOptions {
  /**
   * Local daemon name (default `$MASON_DAEMON`, else 'default'). One daemon per
   * name. Ignored once a hub is targeted.
   */
  daemon?: string
  /** The same as `daemon`, maestro-d's spelling. */
  name?: string
  /**
   * Connect to a hub, or any daemon's TCP listener, at `host[:port]`
   * (default port 7433) or `https://host[:port]`; `true` means localhost.
   * Nothing is spawned, and calls send no host directories (`cwd`): the
   * hub is another machine. Default `$MAESTRO_D_HUB`. `false` ignores
   * `$MAESTRO_D_HUB` and, with no `url`, opens this machine's named daemon:
   * a program that also drives a hub sets it for the daemon it starts for
   * itself. `connect` still dials a `url` given beside it; `attach` hands
   * that `url` to the device attach and never dials it, unless it is a
   * Mason target's (its path ends in `/api/v2/test-devices`) beside
   * `hub: true`. `true` beside a `url` with a path is redundant: the url is
   * the target.
   */
  hub?: string | true | false
  /** Connect through this home’s local hub socket. Never starts a process. */
  hubSocket?: boolean
  /**
   * Connect to a daemon's TCP listener (`http://host:7788`) instead of the
   * local unix socket. Nothing is spawned in this mode. Unlike `hub`, calls
   * still send the working directory (a loopback daemon shares the disk).
   *
   * A url with a path is a target (a Mason master's or host's
   * `https://<origin>/api/v2/test-devices`): every call goes to that path
   * plus what follows the client's `/v1/`, as to a hub (no working
   * directory; outputs fetched back), with `token` (an API key) as the
   * bearer.
   */
  url?: string
  /**
   * PEM trust roots (the text, or a file path) for an https:// hub with a
   * self-signed certificate. Default `$MAESTRO_D_CA`.
   */
  ca?: string | Buffer
  /**
   * The server's public key pin, `sha256//<base64>` as `masond status`
   * prints it: every TLS connection is checked against it, in place of the
   * certificate chain, before any request is sent. https:// only, not with
   * `ca`.
   */
  pin?: string
  /**
   * The holder session of a connection to a Mason target
   * (`…/api/v2/test-devices`). By default this process has one of its own
   * per master and API key, shared with its `MasonMaster` clients, which
   * begins at its first `lease()` or test machine: leases
   * taken under it are closed to every other holder of the key, and the
   * master ends them (and the session's test machines) at the last
   * `close()`, or within 3 minutes of this process's death.
   * `$MASON_HOLDER`, when set, names the session instead, which this process
   * then neither beats nor ends. An id joins that session, beating it, and
   * ends it only when this process began it; it begins at once, and connect
   * rejects when the master refuses it. `false` takes leases under
   * none, which every caller of the key may use: for a lease another process
   * takes over with `claim(lease.id)`. A key that may not lease, and a master
   * without holder sessions, go on with none.
   */
  holderSession?: string | false
  /** Aborts every request made through this handle. */
  signal?: AbortSignal
}

export interface DeviceAttachOptions extends AttachOptions {
  /** Device id / UDID (default `$MASON_DEVICE`, else the only attached device). */
  device?: string
  /** Aborts every request made through the returned device handle. */
  signal?: AbortSignal
}

export interface LeaseOptions {
  /** The device to lease, by id (normalized through the hub; an id the hub does not list rejects with DEVICE_NOT_FOUND). */
  device?: string
  /**
   * Or the first free device that matches. With `location: 'cloud'` the hub
   * that holds the provider's credentials launches a cloud device for the
   * lease, and ends it when the lease ends.
   */
  select?: LeaseSelector
  /** A cloud lease's launch settings: idle release, Appium version, caps, app id. */
  cloud?: Pick<
    CloudSpec,
    'idleReleaseSec' | 'appiumVersion' | 'caps' | 'appId' | 'bootTimeoutSec'
  >
  /**
   * The lease's window in seconds (default the hub's: 8 hours, or the
   * device's maximum when that is shorter). It is fixed: using the device
   * never extends it, and nothing renews it on its own; call
   * `device.renew()`. Over the device's maximum (`maxSec`) is USAGE.
   */
  ttlSec?: number
  /**
   * Who holds the lease, as listings show it (default user@host). On
   * Mason's engine the principal holds it, and this is its `label`.
   */
  holder?: string
  /** What the window is for, up to 200 characters in listings. */
  description?: string
  /**
   * How to attach the leased device (default `{}`: attach it with the hub's
   * defaults). `false` only reserves it.
   */
  attach?: AttachOptions | false
  /**
   * Names this one attempt to get a lease (default a fresh UUID over TCP).
   * For up to 10 minutes the engine answers a repeated id with the first
   * call's answer: a grant even after its lease was released, and a refusal
   * such as DEVICE_IN_USE possibly even when the repeat names another device.
   * So repeat an id, with the same options, only to learn the outcome of a
   * call whose answer was lost; a new lease, another device, another
   * `ttlSec` or `attach`, or another try after a refusal needs a new id. A
   * repeated grant is looked up first, and rejects LEASE_EXPIRED
   * when its lease has ended. The repeated call takes the lease over, as
   * `claim()` does: `release()` or `close()` on either client ends it for
   * both. When the lookup or the attach of a repeated grant fails, the lease
   * stays held, since another handle or process may be using it, and the
   * error's `details.lease` is its id, for `release(id)`. That includes a
   * grant whose first answer was lost on the way and that this call's own
   * retry collected: the two cannot be told apart. An id that is empty or
   * only whitespace, or that a header cannot carry, is a TypeError.
   */
  requestId?: string
  signal?: AbortSignal
}

export interface ReserveOptions {
  /** The device to reserve, by id, as for `lease()`. */
  device?: string
  /**
   * Or the first device that matches and is free for the whole window
   * (ready now; never booted, an emulator or a cloud device). A
   * reservation never waits, so it takes no `waitSec`.
   */
  select?: Omit<LeaseSelector, 'boot' | 'location' | 'provider' | 'waitSec'>
  /**
   * The window's start: a Date or an RFC 3339 string, at most the hub's
   * lead ahead (24 hours by default). This machine's clock goes with it,
   * and the hub refuses it more than 60 s off its own.
   */
  startAt: Date | string
  /** The window's length in seconds, as for `lease()`. */
  ttlSec?: number
  /**
   * Who holds it, as listings show it (default user@host). On Mason's
   * engine the principal holds it, and this is its `label`.
   */
  holder?: string
  /** What the window is for, up to 200 characters in listings. */
  description?: string
  signal?: AbortSignal
}

/**
 * `npm run typecheck` fails when `ReserveOptions.select` takes `waitSec`:
 * only a lease waits. A type alone, so nothing of it is emitted.
 */
type ReserveSelectRefusesWaitSec<T extends true> = T
type _ReserveSelectWaitSecCheck = ReserveSelectRefusesWaitSec<
  'waitSec' extends keyof NonNullable<ReserveOptions['select']> ? false : true
>

export interface ClaimOptions {
  /** How to attach the device (default `{}`); `false` only takes the lease. */
  attach?: AttachOptions | false
  signal?: AbortSignal
}

export interface ShutdownOptions {
  /** Milliseconds to wait for the process to exit (default 15000; 0 = don't wait). */
  wait?: number
  signal?: AbortSignal
}

export class Mason {
  /** Daemon name. */
  readonly name: string
  /** daemon.json as of connect (undefined for `url` connections until `status()`). */
  info?: DaemonInfo
  /** True when `connect()` spawned the process. */
  readonly started: boolean
  readonly signal?: AbortSignal
  private readonly transport: Transport
  /**
   * The daemon's key in `<home>/leases.json`: its base URL, or
   * `unix:<name>` over the unix socket (as the CLI keys it).
   */
  readonly leaseKey: string
  /** The handles holding the leases this process took, by lease id; `close()` releases them. */
  private readonly leased = new Map<string, MasonDevice>()
  /**
   * Every handle bound to a lease, owned or not, by lease id, for
   * `release()` to clear. They are held weakly: a handle its caller has
   * dropped is collected, and leaves with its entry.
   */
  private readonly bound = new Map<string, Set<WeakRef<MasonDevice>>>()
  private readonly collected = new FinalizationRegistry<() => void>((unbind) =>
    unbind(),
  )
  // A serial previously returned by this client can still be held by a caller.
  // Keep those aliases even when leases.json cannot be written.
  private readonly emulatorAliases = new Map<string, Set<string>>()
  /** What each lease's handles attach again with, after a hub restart. */
  private readonly savedAttaches = new SavedAttaches()
  /** leases.json writes, one after another in the order they were made. */
  private leaseWrites: Promise<unknown> = Promise.resolve()
  /**
   * AWS Device Farm itself, without a device: the account, the uploaded
   * apps, an upload from the daemon's machine (a local caller only) and the
   * remote access sessions. Through a hub they reach the hub that holds the
   * credentials; `hub` names one.
   */
  readonly devicefarm: DeviceFarmUtilities

  private constructor(
    name: string,
    transport: Transport,
    started: boolean,
    leaseKey: string,
    info?: DaemonInfo,
    signal?: AbortSignal,
    private readonly bin?: string,
    private readonly holder?: Holder,
  ) {
    this.name = name
    this.transport = transport
    this.started = started
    this.leaseKey = leaseKey
    this.devicefarm = new DeviceFarmUtilities(transport, () => this.signal)
    if (info) this.info = info
    if (signal) this.signal = signal
    if (holder) {
      transport.holder = (keeps) => holder.header(keeps)
      transport.onHolderEnded = (id) => holder.ended(id)
    }
    // Which of a device's leases has started is judged by this machine's
    // clock, which may be up to a minute off the hub's: at one lease's end
    // and the next one's start, a refused request goes once more with the
    // other one on file.
    transport.otherLease = (device, failed) => {
      if (isEmulatorTarget(device)) return undefined
      try {
        return currentLease(
          this.records().filter((r) => r.id !== failed),
          device,
        )?.id
      } catch {
        return undefined
      }
    }
    // A lease the hub reports expired leaves leases.json too.
    transport.onLeaseExpired = async (_device, lease) => {
      await this.forgetLease({ id: lease })
    }
  }

  /**
   * Connect to the named daemon, starting `mason daemon serve` in the
   * background when it is not running (pass `spawn: false` to refuse).
   */
  static async connect(opts: ConnectOptions = {}): Promise<Mason> {
    if (opts.hub === false && opts.hubSocket)
      throw new TypeError('hub: false and hubSocket cannot be combined')
    if (
      typeof opts.holderSession === 'string' &&
      (opts.hubSocket ||
        typeof opts.hub === 'string' ||
        opts.url === undefined ||
        !isMasonTargetURL(opts.url))
    )
      throw MasonError.of(
        'USAGE',
        "holderSession: a holder session needs a Mason target's url (https://<origin>/api/v2/test-devices)",
      )
    if (opts.hubSocket) {
      const info = readHubInfo()
      if (!info || !pidAlive(info.pid))
        throw MasonError.of(
          'DAEMON_UNAVAILABLE',
          'the local hub is not running',
        )
      const transport = new Transport({
        socketPath: info.socketPath,
        hub: true,
      })
      const local = new Mason(
        info.name,
        transport,
        false,
        'unix:hub/run',
        info,
        opts.signal,
        opts.bin,
      )
      await local.hubStatus()
      return local
    }
    const name = resolveName(opts.daemon ?? opts.name)
    // A url with a path is a target, in hub mode: a redundant hub: true
    // beside it keeps it the target, as hub: false does.
    const target = opts.url !== undefined && isTargetURL(opts.url)
    const hub =
      opts.hub === false || (opts.hub === true && target)
        ? undefined
        : (opts.hub ??
          (opts.url ? undefined : process.env[ENV_HUB] || undefined))
    if (hub !== undefined || opts.url) {
      const url = hub !== undefined ? hubURL(hub) : (opts.url as string)
      const hubMode = hub !== undefined || target
      const token = opts.token ?? (process.env[ENV_TOKEN] || undefined)
      const ca = readCA(opts.ca ?? (process.env[ENV_CA] || undefined))
      const t = new Transport({ url, token, ca, pin: opts.pin, hub: hubMode })
      const holder =
        target && isMasonTargetURL(url)
          ? joinHolder({
              url: t.describe.slice(0, -'/test-devices'.length),
              token,
              ca,
              pin: opts.pin,
              holderSession: opts.holderSession,
            })
          : undefined
      const d = new Mason(
        hubMode ? t.describe : name,
        t,
        false,
        baseURL(url),
        undefined,
        opts.signal,
        opts.bin,
        holder,
      )
      try {
        await holder?.ready(opts.signal)
        const st = await d.status()
        d.info = st.daemon
      } catch (err) {
        void holder?.close()
        throw err
      }
      return d
    }
    const { info, transport, started } = await ensureDaemon(name, {
      ...opts,
      signal: opts.signal,
    })
    return new Mason(
      name,
      transport,
      started,
      `unix:${name}`,
      info,
      opts.signal,
      opts.bin,
    )
  }

  /** `connect()` and `attach()` in one call. */
  static async attach(
    opts: ConnectOptions & DeviceAttachOptions,
  ): Promise<MasonDevice> {
    const {
      daemon,
      name,
      hub,
      hubSocket,
      url,
      ca,
      pin,
      holderSession,
      signal,
      spawn,
      idleTimeout,
      http,
      token,
      startTimeout,
      extraArgs,
      bin,
      log,
      ...attach
    } = opts
    // With a hub option (a hub, the hub socket, or hub: false for this
    // machine's daemon), url is handed to the device attach, which the
    // daemon keeps as the session's url without navigating to it (a web
    // start page is appId), and is never a daemon to dial; without one it
    // is the daemon's address. A Mason target's url beside hub: true is
    // the address too.
    const masonTarget =
      hub === true && url !== undefined && isMasonTargetURL(url)
    const pageURL =
      !masonTarget &&
      (typeof hub === 'string' ||
        hub === true ||
        hub === false ||
        hubSocket === true)
    const d = await Mason.connect({
      daemon,
      name,
      hub,
      hubSocket,
      url: pageURL ? undefined : url,
      ca,
      pin,
      holderSession,
      signal,
      spawn,
      idleTimeout,
      http,
      token,
      startTimeout,
      extraArgs,
      bin,
      log,
    })
    if (pageURL && url !== undefined)
      return d.attach({ ...attach, url, signal })
    return d.attach({ ...attach, signal })
  }

  private sig(signal?: AbortSignal): AbortSignal | undefined {
    return anySignal(signal, this.signal)
  }

  // -------------------------------------------------------------------------
  // Daemon

  /** Daemon info and every device it knows. */
  async status(opts: { signal?: AbortSignal } = {}): Promise<StatusResult> {
    return this.transport.json<StatusResult>('/v1/status', {
      signal: this.sig(opts.signal),
    })
  }

  /** Resolves when the daemon answers; rejects with DAEMON_UNAVAILABLE. */
  async ping(timeoutMs = 3000): Promise<void> {
    await this.transport.json<StatusResult>('/v1/status', {
      timeout: timeoutMs,
    })
  }

  /**
   * Stop the daemon: detaches every device, shuts down the simulators and
   * emulators it booted, and exits. A hub is stopped only from its own
   * machine: over TCP this rejects with FORBIDDEN. A hub keeps its active
   * leases and reservations, and the devices it booted for a live lease stay
   * booted; its next start restores them. To end them as well, run
   * `maestro-d-hub stop --end-leases`.
   */
  async shutdown(opts: ShutdownOptions = {}): Promise<void> {
    await this.transport.json<Envelope>('/v1/shutdown', {
      method: 'POST',
      signal: this.sig(opts.signal),
    })
    this.transport.close()
    const wait = opts.wait ?? 15_000
    if (wait > 0 && this.info) {
      if (!(await waitForExit(this.info, wait))) {
        throw MasonError.of(
          'DAEMON_UNAVAILABLE',
          `daemon "${this.name}" (pid ${this.info.pid}) did not exit within ${wait}ms`,
        )
      }
    }
  }

  /**
   * Release every lease this handle holds (on a hub), then close idle
   * connections; the daemon keeps running. The last connection of this
   * process's holder session ends that too, and with it the test machines
   * made under it.
   */
  async close(): Promise<void> {
    const held = [...this.leased.values()]
    try {
      await Promise.allSettled(held.map((dev) => dev.release()))
      await this.leaseWrites
    } finally {
      this.bound.clear()
      this.transport.close()
      await this.holder?.close()
    }
  }

  /**
   * The id of the holder session this connection takes leases under, if any,
   * known before the session begins at the first of them.
   */
  get holderSession(): string | undefined {
    return this.holder?.id
  }

  /** True when the daemon is a hub: it leases its devices (`maestro-d hub start`). */
  get leasing(): boolean {
    return Boolean(this.info?.hub)
  }

  /**
   * Lease a device on a hub, by id or by selector, and return its handle:
   * attached (unless `attach: false`) and sending the lease with every
   * request. The lease is a fixed window (`ttlSec`); nothing renews it on
   * its own (`device.renew()` does). It is recorded in
   * `<home>/leases.json`, like `mason lease`, and ends with
   * `device.release()`, `release(lease.id)` or `close()`. A call repeated
   * with the same `requestId` resolves with the lease the first one got,
   * while that lease lasts; one that another holder session took, a process
   * that died say, rejects `FORBIDDEN` (`details.holderId`).
   */
  async lease(opts: LeaseOptions): Promise<MasonDevice> {
    if (!opts || (opts.device === undefined) === (opts.select === undefined)) {
      throw new TypeError('lease() needs a device or a select, not both')
    }
    // HTTP strips the spaces around a header, so a blank id reaches no hub.
    if (opts.requestId?.trim() === '')
      throw new TypeError('lease() needs a requestId that is not blank')
    if (opts.requestId !== undefined && !isHeaderValue(opts.requestId))
      throw new TypeError('lease() needs a requestId that a header can carry')
    if (!this.info?.hub)
      await this.status({ signal: opts.signal }).then(
        (st) => (this.info = st.daemon),
      )
    if (!this.info?.hub) {
      throw MasonError.of(
        'USAGE',
        `daemon ${this.name} is not a hub and has no leases (start one with \`maestro-d hub start\`)`,
      )
    }
    const cfg = this.leasedAttach(opts.attach)
    const signal = this.sig(opts.signal)
    const body: Record<string, unknown> = {
      ttlSec: opts.ttlSec,
      holder: opts.holder ?? defaultHolder(),
      description: opts.description,
    }
    if (opts.device !== undefined)
      body.device = await this.normalize(opts.device, signal)
    else body.select = opts.select
    if (opts.cloud) body.cloud = opts.cloud
    // Files to upload need the lease first (a hub's blob routes do), and a
    // hub's lease file keeps the request, so an attach with either files or
    // an init script's text follows the lease; any other goes in the same
    // call.
    const later =
      cfg !== undefined &&
      (hasScriptText(cfg) || (this.transport.hub && localFiles(cfg).length > 0))
    if (cfg !== undefined && !later) body.attach = cfg
    await this.holder?.begin(signal)
    const { value: res, headers } = await this.transport.jsonAnswer<
      Envelope & { lease: Lease; device?: DeviceInfo }
    >('/v1/leases', {
      method: 'POST',
      body,
      signal,
      requestId:
        opts.requestId ?? (this.transport.tcp ? randomUUID() : undefined),
    })
    // The caller's id was answered before: to another call, whose lease can
    // have ended since or be in use, or to this call's own first attempt,
    // whose answer was lost. Nothing tells the two apart, so a failure keeps
    // the lease and names it. (An id made here is repeated only by this
    // call's own retries.)
    const replayed =
      opts.requestId !== undefined &&
      headers[REPLAYED_HEADER.toLowerCase()] === 'true'
    const { holderId } = res.lease
    // Request ids are the key's, and a lease is its session's: this
    // connection could neither use nor release it.
    if (replayed && holderId && holderId !== this.holderSession)
      throw namingLease(
        MasonError.of(
          'FORBIDDEN',
          `requestId ${opts.requestId}: its lease ${res.lease.id} belongs to another holder session, ${holderId}; lease with a new requestId, or connect with that holderSession`,
          { details: { holderId } },
        ),
        res.lease.id,
      )
    const lease = replayed
      ? await this.activeGrant(res.lease.id, signal).catch((err: unknown) => {
          throw namingLease(err, res.lease.id)
        })
      : res.lease
    const previous = this.transport.leases.get(lease.device)
    this.transport.leases.set(lease.device, lease.id)
    let info: DeviceInfo = res.device ?? {
      id: lease.device,
      platform: '',
      ready: true,
      attached: false,
    }
    // An emulator's serial can have moved since the first answer.
    if (replayed) info = { ...info, id: lease.device }
    try {
      if (later)
        info = await this.openAttach(
          this.attachBase(lease.device, lease),
          cfg as AttachOptions,
          signal,
        )
    } catch (err) {
      if (!replayed)
        await this.transport
          .json<Envelope>(`/v1/leases/${encodeURIComponent(lease.id)}`, {
            method: 'DELETE',
          })
          .catch(() => undefined)
      if (this.transport.leases.get(lease.device) === lease.id) {
        if (replayed && previous !== undefined)
          this.transport.leases.set(lease.device, previous)
        else this.transport.leases.delete(lease.device)
      }
      throw replayed ? namingLease(err, lease.id) : err
    }
    return this.bindDevice(info, lease, cfg, signal, true, opts.device)
  }

  /**
   * Reserve a device on a hub for a window that starts later
   * (`POST /v1/reservations`), and resolve with the lease, in state
   * 'scheduled'. Nothing is attached and nothing waits for the start: keep
   * `lease.id`, and from the start take the device with `claim(lease.id)`,
   * in this process or any other. It is recorded in `<home>/leases.json`
   * like `mason reserve`. Before the start, requests with it reject
   * LEASE_NOT_STARTED. It is held under no holder session, so neither
   * `close()` nor this process's death ends it. Cancel it with
   * `DELETE /v1/leases/{id}` or `mason release --lease`. A hub that predates
   * reservations rejects USAGE "does not take reservations".
   */
  async reserve(opts: ReserveOptions): Promise<Lease> {
    if (!opts || (opts.device === undefined) === (opts.select === undefined)) {
      throw new TypeError('reserve() needs a device or a select, not both')
    }
    if (opts.startAt === undefined)
      throw new TypeError('reserve() needs startAt')
    if (!this.info?.hub)
      await this.status({ signal: opts.signal }).then(
        (st) => (this.info = st.daemon),
      )
    if (!this.info?.hub) {
      throw MasonError.of(
        'USAGE',
        `daemon ${this.name} is not a hub and has no reservations (start one with \`maestro-d hub start\`)`,
      )
    }
    const signal = this.sig(opts.signal)
    const startAt =
      opts.startAt instanceof Date ? rfc3339(opts.startAt) : opts.startAt
    const body: Record<string, unknown> = {
      startAt,
      ttlSec: opts.ttlSec,
      holder: opts.holder ?? defaultHolder(),
      description: opts.description,
    }
    if (opts.device !== undefined)
      body.device = await this.normalize(opts.device, signal)
    else body.select = opts.select
    body.clientTime = rfc3339(new Date())
    let res: Envelope & { lease: Lease; device?: DeviceInfo }
    try {
      res = await this.transport.json<
        Envelope & { lease: Lease; device?: DeviceInfo }
      >('/v1/reservations', {
        method: 'POST',
        body,
        signal,
        requestId: this.transport.tcp ? randomUUID() : undefined,
      })
    } catch (err) {
      if (
        err instanceof MasonError &&
        err.code === 'USAGE' &&
        err.message.startsWith('no route for POST /v1/reservations')
      ) {
        throw MasonError.of(
          'USAGE',
          `hub ${this.name} does not take reservations; it needs a maestro-d release that has them`,
          {
            details: { hub: this.name, reason: 'reservations-unsupported' },
          },
        )
      }
      throw err
    }
    await this.recordLease(res.lease)
    return res.lease
  }

  /**
   * Take a lease by its id (a reservation from its start, or a lease
   * handed over) and return its handle: attached (unless `attach: false`),
   * sending the lease, recorded in `<home>/leases.json`, and released by
   * `device.release()` or `close()` as a `lease()` handle is. A reservation
   * that has not started rejects LEASE_NOT_STARTED (`details.startsAt`), and
   * nothing is held. A lease another process took under its holder session is
   * FORBIDDEN here: one handed over by id is taken with
   * `holderSession: false`.
   */
  async claim(leaseId: string, opts: ClaimOptions = {}): Promise<MasonDevice> {
    if (!leaseId) throw new TypeError('claim() needs a lease id')
    const cfg = this.leasedAttach(opts.attach)
    const signal = this.sig(opts.signal)
    const lease = await this.lookupGrant(leaseId, signal)
    if (lease.state === 'scheduled') {
      throw MasonError.of(
        'LEASE_NOT_STARTED',
        `lease ${lease.id} on ${lease.device} starts at ${lease.startsAt}; claim it then`,
        {
          details: { lease: lease.id, startsAt: lease.startsAt },
        },
      )
    }
    if (!lease.device)
      throw MasonError.of(
        'DEVICE_NOT_FOUND',
        'the leased emulator is unavailable',
      )
    // A failed attach puts back the lease the device had in this process
    // (an earlier lease() or claim() handle keeps sending it).
    const previous = this.transport.leases.get(lease.device)
    this.transport.leases.set(lease.device, lease.id)
    const base = this.attachBase(lease.device, lease)
    let info: DeviceInfo
    try {
      info =
        cfg === undefined
          ? (
              await this.transport.json<Envelope & { device: DeviceInfo }>(
                devicePath(base),
                { signal },
              )
            ).device
          : await this.openAttach(base, cfg, signal)
    } catch (err) {
      if (this.transport.leases.get(lease.device) === lease.id) {
        if (previous === undefined) this.transport.leases.delete(lease.device)
        else this.transport.leases.set(lease.device, previous)
      }
      throw err
    }
    return this.bindDevice(info, lease, cfg, signal, true)
  }

  /**
   * Renew a lease by its id, with or without a handle on its device: its
   * window starts again now and lasts `ttlSec` seconds (default the lease's
   * own window). Every handle bound to the lease and its entry in
   * `<home>/leases.json` take the new window. Over the device's maximum
   * (`maxSec`) rejects USAGE; an id the hub does not know, or a lease that
   * has ended, LEASE_EXPIRED, and the lease is then forgotten.
   */
  async renew(
    leaseId: string,
    opts: { ttlSec?: number; signal?: AbortSignal } = {},
  ): Promise<Lease> {
    if (!leaseId) throw new TypeError('renew() needs a lease id')
    let lease: Lease
    try {
      const res = await this.transport.json<Envelope & { lease: Lease }>(
        `/v1/leases/${encodeURIComponent(leaseId)}/renew`,
        {
          method: 'POST',
          body: opts.ttlSec !== undefined ? { ttlSec: opts.ttlSec } : {},
          signal: this.sig(opts.signal),
        },
      )
      lease = res.lease
    } catch (err) {
      if (err instanceof MasonError && err.code === 'LEASE_EXPIRED')
        await this.forgetGrant(leaseId)
      throw err
    }
    const handles = this.handlesOf(leaseId)
    const held =
      handles.find((dev) => dev.lease)?.lease ??
      this.records().find((r) => r.id === leaseId)
    // A lease that is neither bound nor on file is another process's to record.
    if (!held) return lease
    // A restored emulator renewed while absent has no device; it keeps its target.
    if (!lease.device) lease = { ...lease, device: held.device }
    for (const dev of handles) dev.updateLease(lease)
    await this.recordLease(lease, undefined, false)
    return lease
  }

  /**
   * End a lease by its id, with or without a handle on its device: one a
   * `lease()` whose answer was lost took, or one another process recorded.
   * The lease is forgotten (by this client, by every handle of it bound to
   * the lease, and in `<home>/leases.json`) once the hub has ended it or
   * answers that it is already gone, which resolves too. Any other failure
   * rejects and keeps it, so it can be released again. Resolves with a cloud
   * device's minutes, as `device.release()` does.
   */
  async release(
    leaseId: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ deviceMinutes?: DeviceMinutes }> {
    if (!leaseId) throw new TypeError('release() needs a lease id')
    let minutes: DeviceMinutes | undefined
    try {
      const res = await this.transport.json<
        Envelope & { deviceMinutes?: DeviceMinutes }
      >(`/v1/leases/${encodeURIComponent(leaseId)}`, {
        method: 'DELETE',
        signal: this.sig(opts.signal),
      })
      minutes = res.deviceMinutes
    } catch (err) {
      // LEASE_NOT_FOUND is not an ErrorCode, so the codes compare as strings.
      const code: string | undefined =
        err instanceof MasonError ? err.code : undefined
      if (code !== 'LEASE_EXPIRED' && code !== 'LEASE_NOT_FOUND') throw err
    }
    await this.forgetGrant(leaseId)
    return minutes ? { deviceMinutes: minutes } : {}
  }

  /** The handles bound to a lease that are still in use. */
  private handlesOf(leaseId: string): MasonDevice[] {
    const handles = new Set<MasonDevice>()
    for (const ref of this.bound.get(leaseId) ?? []) {
      const dev = ref.deref()
      if (dev) handles.add(dev)
    }
    const owned = this.leased.get(leaseId)
    if (owned) handles.add(owned)
    return [...handles]
  }

  /** Forget a lease that has ended: in every handle, this client and leases.json. */
  private async forgetGrant(leaseId: string): Promise<void> {
    for (const dev of this.handlesOf(leaseId)) {
      dev.unbindLease()
      dev.info = { ...dev.info, attached: false }
    }
    this.leased.delete(leaseId)
    this.bound.delete(leaseId)
    await this.forgetLease({ id: leaseId })
  }

  private async bindDevice(
    info: DeviceInfo,
    lease: Lease,
    cfg: AttachOptions | undefined,
    signal: AbortSignal | undefined,
    owned: boolean,
    requestedDevice?: string,
  ): Promise<MasonDevice> {
    if (isEmulatorTarget(lease.device) && info.id !== lease.device) {
      if (this.transport.leases.get(lease.device) === lease.id)
        this.transport.leases.delete(lease.device)
      requestedDevice ??= lease.device
      lease = { ...lease, device: info.id }
    }
    // A reused driver ignored this call's options. Keep its caller-side
    // file references so either client can reopen it after a hub restart.
    // Older hubs omit attachReused on a redundant plain attach.
    const keepAttach =
      cfg !== undefined && (info.attachReused ?? Object.keys(cfg).length === 0)
    const saved = cfg && this.savedAttaches.of(lease)
    if (saved && !keepAttach) saved.attach = cfg
    const onFile = await this.recordLease(
      lease,
      cfg && withoutScriptText(cfg),
      owned,
      requestedDevice,
      keepAttach,
    )
    if (saved) saved.attach ??= onFile ?? cfg
    const dev = new MasonDevice(this.transport, this, info, signal)
    const ref = new WeakRef(dev)
    const unbind = (): void => {
      const refs = this.bound.get(lease.id)
      refs?.delete(ref)
      if (refs?.size === 0) this.bound.delete(lease.id)
    }
    dev.holdLease(lease, {
      onRenew: async (l) => {
        await this.recordLease(l, undefined, false)
      },
      onRebind: async (l) => {
        await this.recordLease(l, undefined, false)
      },
      reattach:
        saved &&
        ((base, sig) => {
          const attach = saved.attach ?? {}
          checkScriptText(attach)
          return this.openAttach(base, attach, sig)
        }),
      onRelease: async (_d, l) => {
        this.leased.delete(l.id)
        unbind()
        await this.forgetLease(l)
      },
    })
    const refs = this.bound.get(lease.id)
    if (refs) refs.add(ref)
    else this.bound.set(lease.id, new Set([ref]))
    this.collected.register(dev, unbind)
    if (owned) this.leased.set(lease.id, dev)
    return dev
  }

  /**
   * Run one leases.json write after the ones before it. A write that fails
   * leaves the live grant usable (the hub is the authority) and is reported
   * as a process warning, never dropped silently.
   */
  private writeLeaseFile<T>(
    what: string,
    write: () => Promise<T>,
  ): Promise<T | undefined> {
    const run = this.leaseWrites.then(write).catch((err: unknown) => {
      process.emitWarning(
        `mason: could not ${what}: ${err instanceof Error ? err.message : String(err)}`,
        { code: 'MASON_LEASE_FILE' },
      )
      return undefined
    })
    this.leaseWrites = run
    return run
  }

  /**
   * Record a lease in leases.json (best effort: the hub is the authority).
   * With keepAttach, answers the attach that was on file before. The binary's
   * answer alone does not tell: some versions answer what they were sent.
   */
  private async recordLease(
    lease: Lease,
    attach?: AttachOptions,
    replaceStarted = true,
    requestedDevice?: string,
    keepAttach = false,
  ): Promise<AttachOptions | undefined> {
    if (isEmulatorTarget(lease.device)) {
      const aliases = this.emulatorAliases.get(lease.id) ?? new Set<string>()
      aliases.add(lease.device)
      if (requestedDevice) aliases.add(requestedDevice)
      this.emulatorAliases.set(lease.id, aliases)
    }
    this.savedAttaches.seen(lease)
    let before: AttachOptions | undefined
    const kept = await this.writeLeaseFile(
      `record lease ${lease.id}`,
      async () => {
        if (keepAttach)
          before = loadLeases().find(
            (r) => r.hub === this.leaseKey && r.id === lease.id,
          )?.attach
        return await recordLease(
          this.leaseKey,
          lease,
          attach,
          replaceStarted,
          requestedDevice,
          this.bin,
          keepAttach,
        )
      },
    )
    this.savedAttaches.dropEnded(lease, () =>
      loadLeases().filter((r) => r.hub === this.leaseKey),
    )
    return before && (kept ?? before)
  }

  private async forgetLease(lease: Pick<Lease, 'id'>): Promise<void> {
    this.emulatorAliases.delete(lease.id)
    this.savedAttaches.drop(lease)
    for (const [device, credential] of this.transport.leases) {
      if (credential === lease.id) this.transport.leases.delete(device)
    }
    await this.writeLeaseFile(`drop lease ${lease.id}`, () =>
      dropLease(this.leaseKey, lease.id, this.bin),
    )
  }

  /**
   * This hub's leases on file that this client may use: one taken under
   * another holder session is that session's alone, though agents may share
   * a home.
   */
  private records(): LeaseRecord[] {
    return loadLeases().filter(
      (r) =>
        r.hub === this.leaseKey &&
        (!r.holderId || r.holderId === this.holderSession),
    )
  }

  /**
   * The lease this client holds on a hub's device: one taken in this
   * process, else one in leases.json (from `mason lease` in the same
   * home), which is then sent with the device's requests. Undefined when
   * it holds none.
   */
  private heldLease(id: string): LeaseRecord | undefined {
    const matches = this.records().filter(
      (r) =>
        r.device === id ||
        (!isEmulatorTarget(id) && r.device.split('@')[0] === id),
    )
    if (new Set(matches.map((r) => r.device)).size !== 1) return undefined
    const device = matches[0]!.device
    const inProcess = this.transport.leases.get(device)
    const rec = inProcess
      ? matches.find((r) => r.id === inProcess)
      : currentLease(matches)
    if (rec) this.transport.leases.set(device, rec.id)
    return rec
  }

  /**
   * The id a hub returns for a device (GET /v1/devices/{id}); one it does
   * not list (DEVICE_NOT_FOUND) is kept as given.
   */
  private async normalize(id: string, signal?: AbortSignal): Promise<string> {
    try {
      return (await this.device(id, { signal })).id || id
    } catch (err) {
      if (err instanceof MasonError && err.code === 'DEVICE_NOT_FOUND')
        return id
      throw err
    }
  }

  /** Events from every device. Ends when `signal` fires. */
  events(
    opts: { device?: string; after?: number; signal?: AbortSignal } = {},
  ): AsyncIterable<DaemonEvent> {
    const q = new URLSearchParams()
    if (opts.device) q.set('device', opts.device)
    if (opts.after) q.set('after', String(opts.after))
    const qs = q.toString()
    return this.transport.sse<DaemonEvent>(
      '/v1/events' + (qs ? `?${qs}` : ''),
      this.sig(opts.signal),
    )
  }

  // -------------------------------------------------------------------------
  // Devices

  /**
   * Connected devices, booted simulators/emulators, attached sessions and
   * cloud devices, each with its `location` relative to this computer:
   * `local`, `mesh` or `cloud`. The options filter the list.
   */
  async devices(
    opts: DeviceQuery & { signal?: AbortSignal } = {},
  ): Promise<DeviceInfo[]> {
    const { signal, ...q } = opts
    const path = withQuery('/v1/devices', q)
    type Page = Envelope & {
      devices: DeviceInfo[]
      stale?: { hub: string; listedAt?: string }[]
      unreachable?: { hub: string }[]
    }
    const list = async (collectionLease?: string) =>
      this.transport.json<Page>(path, {
        signal: this.sig(signal),
        lease: collectionLease,
      })
    if (!this.leasing) return (await list()).devices
    const leases = new Set(this.transport.leases.values())
    for (const record of this.records()) {
      if (record.id) leases.add(record.id)
    }
    if (leases.size === 0) return (await list()).devices
    const pages: Page[] = []
    for (const lease of leases) pages.push(await list(lease))
    // A page names each hub that did not answer for it. One that answered
    // for another page is listed from that one alone.
    const silent = pages.map(
      (page) =>
        new Set(
          [...(page.stale ?? []), ...(page.unreachable ?? [])].map(
            (p) => p.hub,
          ),
        ),
    )
    const answered = (hub: string) => silent.some((hubs) => !hubs.has(hub))
    // A hub stale for every page is listed from the newest of them.
    const newest = new Map<string, { at: string; page: Page }>()
    for (const page of pages) {
      for (const { hub, listedAt: at = '' } of page.stale ?? []) {
        if (at > (newest.get(hub)?.at ?? '') || !newest.has(hub))
          newest.set(hub, { at, page })
      }
    }
    const devices = new Map<string, DeviceInfo>()
    for (const page of pages) {
      for (const d of page.devices) {
        const hub = d.id.slice(d.id.lastIndexOf('@') + 1)
        if (devices.has(d.id)) continue
        if (d.stale && (answered(hub) || newest.get(hub)?.page !== page))
          continue
        devices.set(d.id, d)
      }
    }
    return [...devices.values()]
  }

  /**
   * The hub's leases and reservations this caller may see
   * (`GET /v1/leases`; on a target, `…/test-devices/leases`).
   */
  async leases(opts: { signal?: AbortSignal } = {}): Promise<Lease[]> {
    const res = await this.transport.json<Envelope & { leases?: Lease[] }>(
      '/v1/leases',
      { signal: this.sig(opts.signal) },
    )
    return res.leases ?? []
  }

  /** One device by id. */
  async device(
    id: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<DeviceInfo> {
    const res = await this.transport.json<Envelope & { device: DeviceInfo }>(
      `/v1/devices/${encodeURIComponent(id)}`,
      {
        signal: this.sig(opts.signal),
      },
    )
    return res.device
  }

  /**
   * The hub's name and version, and each peer's address, link state, RTT
   * and device count (`GET /v1/hub`). Fails `USAGE` on a daemon that is not
   * a hub.
   */
  async hubStatus(opts: { signal?: AbortSignal } = {}): Promise<HubStatus> {
    const res = await this.transport.json<Envelope & { hub: HubStatus }>(
      '/v1/hub',
      { signal: this.sig(opts.signal) },
    )
    return res.hub
  }

  /** Read the device config over the local hub socket. */
  async hubDevices(
    opts: { signal?: AbortSignal } = {},
  ): Promise<HubDevicesResult> {
    return this.transport.json<HubDevicesResult>('/v1/config/devices', {
      signal: this.sig(opts.signal),
    })
  }

  /** Share a device or update its description. Omit description to keep it, or pass an empty string to clear it. */
  async setHubDevice(
    id: string,
    opts: { description?: string; signal?: AbortSignal } = {},
  ): Promise<HubConfigDevice> {
    const res = await this.transport.json<
      Envelope & { device: HubConfigDevice }
    >(`/v1/config/devices/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: { description: opts.description },
      signal: this.sig(opts.signal),
    })
    return res.device
  }

  /** Remove a configured device. endLeases also ends its lease and cancels its reservations. */
  async removeHubDevice(
    id: string,
    opts: { endLeases?: boolean; signal?: AbortSignal } = {},
  ): Promise<Envelope> {
    return this.transport.json<Envelope>(
      withQuery(`/v1/config/devices/${encodeURIComponent(id)}`, {
        endLeases: opts.endLeases,
      }),
      { method: 'DELETE', signal: this.sig(opts.signal) },
    )
  }

  /**
   * What `createDevice()` can make: iOS runtimes and device types, Android
   * system images and hardware profiles. `available` adds the Android
   * images sdkmanager can download. `location: 'cloud'` lists the models
   * the cloud providers can launch instead (in `cloud`), filtered by the
   * other options; `hub` names the hub that answers.
   */
  async catalog(
    opts: CatalogQuery & { signal?: AbortSignal } = {},
  ): Promise<CatalogResult> {
    const { signal, ...q } = opts
    return this.transport.json<CatalogResult>(withQuery('/v1/catalog', q), {
      signal: this.sig(signal),
    })
  }

  /**
   * Create a simulator or AVD and, unless `boot: false`, boot it. It is
   * recorded as created by the daemon, so `deleteDevice()` accepts it.
   * Resolves with the booted device, or the shut-down one (an AVD as
   * `avd:<name>`).
   *
   * With `cloud` it launches a cloud device instead (direct mode: this
   * computer's own daemon, with its own AWS credentials), which is released
   * after `cloud.idleReleaseSec` without a request.
   */
  async createDevice(
    opts: CreateDeviceOptions & { signal?: AbortSignal },
  ): Promise<DeviceInfo> {
    if (opts.cloud) {
      // A cloud device: direct mode, on this computer's own daemon.
      if (!opts.cloud.platform)
        throw new TypeError('createDevice({cloud}) needs cloud.platform')
      // App files are read by the daemon, whose working directory is not
      // this process's: send them absolute (an ARN or blob ref as is).
      const cloud = { ...opts.cloud }
      if (cloud.app) cloud.app = hostPath(cloud.app)
      if (cloud.auxiliaryApps)
        cloud.auxiliaryApps = cloud.auxiliaryApps.map(hostPath)
      const res = await this.transport.json<Envelope & { device: DeviceInfo }>(
        '/v1/devices',
        {
          method: 'POST',
          body: { platform: cloud.platform, create: { cloud } },
          signal: this.sig(opts.signal),
        },
      )
      return res.device
    }
    if (!opts.platform || !opts.name)
      throw new TypeError('createDevice() needs platform and name')
    const { signal, platform, name, boot, bootTimeout, hub, ...create } = opts
    const body: Record<string, unknown> = {
      platform,
      name,
      create: { name, ...create },
    }
    // The hub whose machine creates it goes beside the spec, for Android as for iOS.
    if (hub !== undefined) body.hub = hub
    if (boot !== undefined) body.boot = boot
    if (bootTimeout !== undefined) body.bootTimeout = bootTimeout
    const res = await this.transport.json<Envelope & { device: DeviceInfo }>(
      '/v1/devices',
      {
        method: 'POST',
        body,
        signal: this.sig(signal),
      },
    )
    return res.device
  }

  private async lookupGrant(id: string, signal?: AbortSignal): Promise<Lease> {
    let lease: Lease
    try {
      lease = (
        await this.transport.json<Envelope & { lease: Lease }>(
          `/v1/leases/${encodeURIComponent(id)}`,
          { signal },
        )
      ).lease
    } catch (err) {
      if (err instanceof MasonError && err.code === 'LEASE_EXPIRED')
        await this.forgetLease({ id })
      throw err
    }
    if (lease.id !== id)
      throw MasonError.of('LEASE_EXPIRED', 'the hub returned a different grant')
    return lease
  }

  private async activeGrant(
    grant: string,
    signal?: AbortSignal,
  ): Promise<Lease> {
    const lease = await this.lookupGrant(grant, signal)
    if (lease.state === 'scheduled')
      throw MasonError.of('LEASE_NOT_STARTED', 'the lease has not started')
    if (lease.state !== 'active')
      throw MasonError.of('LEASE_EXPIRED', 'the lease is no longer active')
    if (!lease.device)
      throw MasonError.of(
        'DEVICE_NOT_FOUND',
        'the leased emulator is unavailable',
      )
    return lease
  }

  // A string may be both a stale handle's serial and a sibling's current
  // serial. Only a grant ID can disambiguate those two callers.
  private emulatorGrant(id: string): string | undefined {
    const matches = (alias?: string) =>
      alias !== undefined && (alias === id || alias.split('@')[0] === id)
    const grants = new Set<string>()
    for (const [key, aliases] of this.emulatorAliases) {
      if ([...aliases].some(matches)) grants.add(key)
    }
    for (const r of this.records()) {
      if ([r.device, r.originalDevice, r.requestedDevice].some(matches))
        grants.add(r.id)
    }
    for (const [device, key] of this.transport.leases) {
      if (matches(device)) grants.add(key)
    }
    if (grants.size > 1)
      throw MasonError.of(
        'USAGE',
        'multiple grants match this emulator target; pass its leased device handle',
      )
    return grants.values().next().value
  }

  private async lifecycleTarget(
    target: string | MasonDevice,
    signal?: AbortSignal,
  ): Promise<{ id: string; lease?: string | null }> {
    let grant: string | undefined
    if (typeof target !== 'string') {
      if (target.daemon !== this)
        throw MasonError.of(
          'USAGE',
          'the device belongs to another daemon connection',
        )
      grant = target.lease?.id
      if (this.leasing && !grant)
        throw MasonError.of('USAGE', 'the device handle has no grant')
      target = target.id
    }
    const id = target
    if (!this.leasing || !isEmulatorTarget(id)) return { id, lease: grant }
    grant ??= this.emulatorGrant(id)
    if (!grant) return { id, lease: null }
    const lease = await this.activeGrant(grant, signal)
    await this.recordLease(lease, undefined, false)
    return { id: lease.device, lease: lease.id }
  }

  /**
   * Delete a simulator or AVD by handle, id, name or `avd:<name>`, detaching and
   * stopping it first. Devices the daemon did not create are refused with
   * DEVICE_EXTERNAL unless `force`.
   */
  async deleteDevice(
    target: string | MasonDevice,
    opts: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<DeviceInfo> {
    if (!target) throw new TypeError('deleteDevice() needs an id')
    const signal = this.sig(opts.signal)
    const { id, lease } = await this.lifecycleTarget(target, signal)
    const res = await this.transport.json<Envelope & { device: DeviceInfo }>(
      `/v1/devices/${encodeURIComponent(id)}?delete=true` +
        (opts.force ? '&force=true' : ''),
      { method: 'DELETE', signal, lease },
    )
    return res.device
  }

  /**
   * Boot a simulator or emulator by name (or return it if already booted).
   * Anything booted here is shut down when the daemon exits. `platform` may
   * be left out for `avd:<name>` and for a name or UDID the daemon lists.
   */
  async startDevice(
    opts: BootOptions & { signal?: AbortSignal },
  ): Promise<DeviceInfo> {
    if (!opts.name) throw new TypeError('startDevice() needs a name')
    const { signal, ...body } = opts
    const res = await this.transport.json<Envelope & { device: DeviceInfo }>(
      '/v1/devices',
      {
        method: 'POST',
        body,
        signal: this.sig(signal),
      },
    )
    return res.device
  }

  /**
   * Detach (if attached) and shut a device down. Devices this daemon did
   * not boot are refused with DEVICE_EXTERNAL unless `force`. A cloud
   * device's session is released, and its device minutes returned.
   */
  async stopDevice(
    target: string | MasonDevice,
    opts: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ deviceMinutes?: DeviceMinutes }> {
    const signal = this.sig(opts.signal)
    const { id, lease } = await this.lifecycleTarget(target, signal)
    const res = await this.transport.json<Envelope & { device?: DeviceInfo }>(
      `/v1/devices/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        body: { force: opts.force === true },
        signal,
        lease,
      },
    )
    // A cloud device's answer is the released device, with its minutes.
    return res.device?.deviceMinutes
      ? { deviceMinutes: res.device.deviceMinutes }
      : {}
  }

  /**
   * Restart a phone on a Mason node, by handle or id, and wait until it is
   * ready again: one that this client leases, or, with testDevices.manage, one
   * that nobody has. The lease stays and its session is closed. Rejects with
   * COMMAND_FAILED, its `details` the restart, when the phone is not ready
   * afterwards. With `wait: false` it resolves as the restart begins. Aborting
   * ends the wait, not the restart.
   */
  async restartDevice(
    target: string | MasonDevice,
    opts: RestartOptions = {},
  ): Promise<RestartProgress> {
    if (!target) throw new TypeError('restartDevice() needs an id')
    const signal = this.sig(opts.signal)
    const { id, lease } = await this.lifecycleTarget(target, signal)
    const url = `/v1/devices/${encodeURIComponent(id)}/restart`
    const started = await this.transport.json<
      Envelope & { device: DeviceInfo }
    >(url, {
      method: 'POST',
      body: { allowPasscode: opts.allowPasscode === true },
      signal,
      lease,
    })
    if (typeof target !== 'string')
      target.info = { ...target.info, attached: false }
    if (opts.wait === false) {
      const begun = started.device.prep?.recovery?.restart
      return {
        running: true,
        lastAt: begun?.lastAt ?? '',
        by: begun?.by ?? 'person',
        seen: begun?.seen ?? [],
      }
    }
    const restart = await this.followRestart(id, url, lease, signal)
    if (restart.outcome === 'ok') return restart
    const hand = restart.needsHand ? `; ${restart.needsHand.message}` : ''
    throw MasonError.of(
      'COMMAND_FAILED',
      `the restart of ${id} ${restart.outcome === 'unsure' ? 'ended unsure' : 'failed'}: ${restart.reason}${hand}`,
      { details: { restart } },
    )
  }

  /** Ask after a restart until it ends; the engine may be out of reach for a minute. */
  private async followRestart(
    id: string,
    url: string,
    lease: string | null | undefined,
    signal?: AbortSignal,
  ): Promise<RestartProgress> {
    const began = Date.now()
    let reached = began
    for (;;) {
      await sleep(RESTART_POLL_MS, signal)
      try {
        const { restart } = await this.transport.json<
          Envelope & { restart: RestartProgress }
        >(url, { signal, lease })
        if (!restart.running) return restart
        reached = Date.now()
      } catch (err) {
        const unreached =
          isMasonError(err, 'DAEMON_UNAVAILABLE') ||
          isMasonError(err, 'PEER_UNAVAILABLE')
        if (!unreached || Date.now() - reached >= RESTART_SILENCE_MS) throw err
      }
      if (Date.now() - began >= RESTART_WAIT_MS)
        throw MasonError.of(
          'COMMAND_FAILED',
          `the restart of ${id} has not ended within 13 minutes`,
        )
    }
  }

  /**
   * Open a driver on a device and return its handle. Attaching to an
   * already-attached device returns a handle without reconnecting.
   */
  async attach(opts: DeviceAttachOptions = {}): Promise<MasonDevice> {
    const { device, signal, ...cfg } = opts
    this.checkFlowDir(cfg)
    let id = await this.resolveDevice(device, signal)
    const sig = this.sig(signal)
    let lease: Lease | undefined
    if (this.info?.hub) {
      if (isEmulatorTarget(id)) {
        // Match the saved target before discovery: the serial may now belong to another AVD.
        const matches = (v?: string) =>
          v !== undefined && (v === id || v.split('@')[0] === id)
        const candidates = this.records().filter((r) =>
          [r.device, r.originalDevice, r.requestedDevice].some(matches),
        )
        if (new Set(candidates.map((r) => r.device.split('@')[1])).size > 1)
          throw MasonError.of(
            'USAGE',
            'qualify the emulator target with its hub name',
          )
        const original = candidates.filter(
          (r) =>
            matches(r.originalDevice ?? r.device) || matches(r.requestedDevice),
        )
        const grants = original.length ? original : candidates
        const rec = currentLease(grants)
        if (rec) {
          lease = await this.lookupGrant(rec.id, sig)
          if (this.transport.leases.get(rec.device) === rec.id)
            this.transport.leases.delete(rec.device)
          if (!lease.device)
            throw MasonError.of(
              'DEVICE_NOT_FOUND',
              'the leased emulator is unavailable',
            )
          id = lease.device
          this.transport.leases.set(id, lease.id)
        }
      }
      if (!lease) {
        // An unshared device is visible only with its credential, even for discovery.
        let held = this.heldLease(id)
        if (held) {
          id = held.device
        } else {
          id = await this.normalize(id, sig)
          held = this.heldLease(id)
        }
        const key = this.transport.leases.get(id)
        lease = key ? this.leased.get(key)?.lease : undefined
        if (!lease && held)
          lease = {
            ...held,
            expiresAt: held.expiresAt ?? '',
            ttlSec: held.ttlSec ?? 0,
          }
      }
    }
    const attach = savedAttach(cfg)
    const info = await this.openAttach(this.attachBase(id, lease), attach, sig)
    return lease
      ? this.bindDevice(info, lease, attach, sig, false)
      : new MasonDevice(this.transport, this, info, sig)
  }

  private attachBase(id: string, lease?: Lease): DeviceBase {
    return lease && isEmulatorTarget(id)
      ? (signal) => this.activeGrant(lease.id, signal)
      : `/v1/devices/${encodeURIComponent(id)}`
  }

  /** The saved copy of lease()'s and claim()'s attach; undefined for `false`. */
  private leasedAttach(
    attach: AttachOptions | false | undefined,
  ): AttachOptions | undefined {
    if (attach === false) return undefined
    this.checkFlowDir(attach ?? {})
    return savedAttach(attach ?? {})
  }

  /**
   * Refuse a flowDir a hub would refuse, before anything is leased or
   * uploaded: over TCP it names a directory of the hub's machine.
   */
  private checkFlowDir(cfg: AttachOptions): void {
    if (!cfg.flowDir || !this.info?.hub || !this.transport.tcp) return
    throw MasonError.of(
      'FORBIDDEN',
      "a remote caller cannot set flowDir (a directory on the daemon's host); an init script's relative file starts from this process's working directory",
      { details: { field: 'flowDir' } },
    )
  }

  /** POST …/attach, uploading its files first on a hub. */
  private async openAttach(
    base: DeviceBase,
    cfg: AttachOptions,
    signal?: AbortSignal,
  ): Promise<DeviceInfo> {
    if (this.transport.hub) {
      // The files are on this machine: upload them and send blob refs (a hub
      // refuses its own host paths, and any Appium extra.capsFile).
      const files = localFiles(cfg)
      cfg = withRefs(
        cfg,
        await uploadPaths(this.transport, base, files, this.sig(signal)),
      )
    }
    const res = await this.transport.json<Envelope & { device: DeviceInfo }>(
      devicePath(base, '/attach'),
      {
        method: 'POST',
        body: cfg,
        signal: this.sig(signal),
      },
    )
    return res.device
  }

  /** True when this handle talks to a hub (`hub` / MAESTRO_D_HUB). */
  get hub(): boolean {
    return this.transport.hub
  }

  /** Close the driver on a device by id. */
  async detach(
    target: string | MasonDevice,
    opts: { signal?: AbortSignal } = {},
  ): Promise<void> {
    const signal = this.sig(opts.signal)
    const { id, lease } = await this.lifecycleTarget(target, signal)
    await this.transport.json<Envelope>(
      `/v1/devices/${encodeURIComponent(id)}/detach`,
      {
        method: 'POST',
        signal,
        lease,
      },
    )
  }

  /**
   * Explicit id → $MASON_DEVICE → the only attached device → USAGE.
   * A stale entry's attachment may have ended since, and its hub is silent.
   */
  private async resolveDevice(
    id: string | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    const chosen = id || process.env[ENV_DEVICE]
    if (chosen) return chosen
    const attached = (await this.devices({ signal })).filter(
      (d) => d.attached && !d.stale,
    )
    if (attached.length === 1 && attached[0]) return attached[0].id
    const list = attached.map((d) => `${d.id} (${d.platform})`).join(', ')
    throw MasonError.of(
      'USAGE',
      attached.length === 0
        ? `no device given: pass {device: '<id>'} or set ${ENV_DEVICE}`
        : `several devices are attached; pass {device: '<id>'}: ${list}`,
      { details: { attached: attached.map((d) => d.id) } },
    )
  }
}

/**
 * Resolves a file the daemon reads against this process's directory; an
 * ARN or a `blob:` ref is passed as is.
 */
function hostPath(p: string): string {
  return p.startsWith('arn:') || p.startsWith('blob:') ? p : path.resolve(p)
}

/**
 * Appends a filter object to path as a query string: arrays as comma
 * lists, true as "true", false and empty values left out.
 */
export function withQuery(path: string, q: Record<string, unknown>): string {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null || v === false || v === '') continue
    p.set(k, Array.isArray(v) ? v.join(',') : String(v))
  }
  const qs = p.toString()
  return qs ? `${path}?${qs}` : path
}

/** `md.devicefarm`: AWS Device Farm without a device. */
export class DeviceFarmUtilities {
  constructor(
    private readonly transport: Transport,
    private readonly signal: () => AbortSignal | undefined,
  ) {}

  private path(what: string, hub?: string): string {
    return withQuery(`/v1/providers/devicefarm/${what}`, { hub })
  }

  /** Trial minutes and unmetered devices (`GET /v1/providers/devicefarm/account`). */
  async account(opts: { hub?: string } = {}): Promise<ProviderAccount> {
    return this.transport.json<ProviderAccount>(
      this.path('account', opts.hub),
      { signal: this.signal() },
    )
  }

  /** The project's uploaded apps. */
  async apps(opts: { hub?: string } = {}): Promise<ProviderApps> {
    return this.transport.json<ProviderApps>(this.path('apps', opts.hub), {
      signal: this.signal(),
    })
  }

  /**
   * Upload an .apk or .ipa from the daemon's machine, reusing an identical
   * upload from the last 30 days. A remote caller is refused: install an app
   * on a leased cloud device instead.
   */
  async upload(
    file: string,
    opts: { hub?: string } = {},
  ): Promise<ProviderUpload> {
    return this.transport.json<ProviderUpload>(this.path('apps', opts.hub), {
      method: 'POST',
      body: { app: path.resolve(file) },
      signal: this.signal(),
    })
  }

  /** The project's remote access sessions, each named with its device id. */
  async sessions(opts: { hub?: string } = {}): Promise<ProviderSessions> {
    return this.transport.json<ProviderSessions>(
      this.path('sessions', opts.hub),
      { signal: this.signal() },
    )
  }
}

/**
 * The URL of a hub address: `host`, `host:port`, `[::1]:port`,
 * `http(s)://host[:port]`, or `true` for localhost; the port defaults to
 * 7433.
 */
export function hubURL(hub: string | true): string {
  if (hub === true) return `http://localhost:${DEFAULT_HUB_PORT}`
  let v = String(hub).trim()
  let scheme = 'http'
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(v)
  if (m) {
    scheme = (m[1] as string).toLowerCase()
    v = v.slice(m[0].length)
  }
  if (scheme !== 'http' && scheme !== 'https') {
    throw new TypeError(
      `hub: unsupported scheme ${scheme}:// (use http:// or https://)`,
    )
  }
  v = v.replace(/\/+$/, '')
  if (v === '' || /[/?#@\s]/.test(v))
    throw new TypeError(`hub: expected host[:port], got ${JSON.stringify(hub)}`)
  const hasPort =
    /^\[.*\]:\d+$/.test(v) || (/^[^:]+:\d+$/.test(v) && !v.startsWith('['))
  if (!hasPort) {
    const host = v.includes(':') && !v.startsWith('[') ? `[${v}]` : v
    v = `${host}:${DEFAULT_HUB_PORT}`
  }
  return `${scheme}://${v}`
}

/** A failure with the id of the lease it leaves held in its `details`. */
function namingLease(err: unknown, lease: string): unknown {
  if (!(err instanceof Error)) return err
  const { details } = err as MasonError
  return Object.assign(err, { details: { ...details, lease } })
}

/**
 * A `ca` option's trust roots: PEM text or a Buffer as given, else the file
 * the path names.
 * @internal
 */
export function readCA(
  ca: string | Buffer | undefined,
): string | Buffer | undefined {
  if (ca === undefined || Buffer.isBuffer(ca)) return ca
  if (ca.includes('-----BEGIN')) return ca
  try {
    return fs.readFileSync(ca)
  } catch (err) {
    throw MasonError.of('USAGE', `ca: ${(err as Error).message}`, {
      cause: err,
    })
  }
}

/** The path Mason serves a node's test devices under. */
const TEST_DEVICES_PATH = '/api/v2/test-devices'

/** The path of a url (`host:port` is http://), trailing slashes removed. */
function urlPath(url: string): string {
  try {
    return urlPrefix(new URL(url.includes('://') ? url : `http://${url}`))
  } catch {
    return ''
  }
}

/** True for a url with a path: a target, reached in hub mode. */
function isTargetURL(url: string): boolean {
  return urlPath(url) !== ''
}

/** True for a url whose path ends in Mason's `/api/v2/test-devices`. */
function isMasonTargetURL(url: string): boolean {
  return urlPath(url).endsWith(TEST_DEVICES_PATH)
}

/** A base URL as the CLI keys leases.json by it: no trailing slash, http:// when bare. */
function baseURL(url: string): string {
  const u = url.replace(/\/+$/, '')
  return u.includes('://') ? u : `http://${u}`
}

/** An RFC 3339 time to the second, in UTC. */
function rfc3339(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** Names this client in a lease: user@host. */
function defaultHolder(): string {
  let user = process.env.USER ?? ''
  try {
    user = os.userInfo().username || user
  } catch {
    // no passwd entry (a container): keep $USER
  }
  const host = os.hostname().split('.')[0] ?? ''
  if (user && host) return `${user}@${host}`
  return host || 'mason'
}
