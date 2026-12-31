import { setTimeout as delay } from 'node:timers/promises'
import express, { Router } from 'express'
import { LinkError, type Link } from '../link/link.js'
import {
  asArray,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asValue,
  asEither,
  asNull,
  asString,
} from 'cleaners'
import {
  asBrowserProbe,
  asCapturePermissionView,
  type BrowserProbe,
  type BrowserSet,
  type CapturePermissionView,
  asDiscoveredDevice,
  COMPUTER_DEVICE,
  CONDITIONER_SHAPING_FEATURE,
  isConditionerShaping,
  type NodeShaping,
  type PushedConditioner,
  DEVICE_WORKERS_PATH,
  type DeviceShaping,
  type DeviceWorker,
  type DiscoveredDevice,
  type NodeDevice,
  type NodeDeviceInput,
  type NodeDevicesApplied,
  type BrowserCounts,
  type NodeBrowsersView,
  type NodeDevicesView,
  type PushedDevice,
  type PushedSecrets,
  type SeedDevice,
  type ShapingCall,
  type TestDevicesConfig,
  type TestDevicesSeed,
  type TestDevicesSetting,
  type WdaBuildRequest,
  type WdaStatus,
} from '../shared/api/testDevices.js'
import { version as masonVersion } from '../version.js'
import {
  browsersInput,
  BrowsersRefusal,
  defaultSettings,
  effectiveCounts,
  supportedSets,
  withdrawnSets,
} from './nodeBrowsers.js'
import {
  apiErrors,
  authenticate,
  Conflict,
  json,
  NotFound,
  actorOf,
  type Credentials,
} from './api.js'
import type { MasterDatabase } from './database.js'
import { IN_PROCESS, type NodeRegistry } from './nodes.js'
import { allowRole } from './permissions.js'
import type { Actor } from './roles.js'
import type { Settings } from './settings.js'
import {
  installAppHost,
  SECRET_NAME,
  storedTestSecrets,
  TEST_DEVICES_DEFAULTS,
} from './testDevicesSettings.js'

/** The wait before a node's configuration is pushed, so a burst of changes is pushed once. */
export const PUSH_DEBOUNCE_MS = 200
/** The wait before a node whose seed could not be read is asked again. */
export const SEED_RETRY_MS = 10_000
/**
 * How long a node whose devices name a conditioner waits, after its link
 * comes up, for the discovery report that says whether it has
 * `conditionerShaping`, before it is pushed without it. Its features are
 * in memory only, so this covers a master restart.
 */
export const FEATURES_WAIT_MS = 10_000
/** How long a shared iPhone missing from a node's reports still counts as shared (a cable replugged, a reboot). */
export const IPHONE_GONE_MS = 15 * 60 * 1000

/** The master's own engine, configured in process (P5's `IN_PROCESS` rule). */
export interface LocalTestDevices {
  apply(config: TestDevicesConfig): Promise<unknown>
  seed(): Promise<unknown>
  endLeases(devices: string[]): Promise<unknown>
  /** Ends a caller's leases under these holder sessions. */
  endHolderLeases?(sub: string, holderIds: string[]): Promise<unknown>
  /** Builds WebDriverAgent for the engine's shared iPhones (`testDevices.wdaBuild`). */
  wdaBuild?(request: WdaBuildRequest): Promise<unknown>
  /** Probes the engine's browser again (`testDevices.browserCheck`). */
  browserCheck?(): Promise<unknown>
}

/** A request a manager may correct: 400, or 404 / 409 by `status`. */
export class NodeDevicesRefusal extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message)
  }
}

interface Row {
  node: string
  device: string
  name: string | null
  description: string
  capabilities: string | null
  shaping: string | null
  lease_max_seconds: number | null
  unshare_after_lease: number
  created_at: number
  updated_at: number
}

/** `node_engines.settings`. */
interface EngineSettings {
  adbPath?: string
  /** The master asked the node for its first-boot seed. */
  seedAsked?: boolean
  /** The browsers the node offers: each capability set's count, 0 to 16. */
  browsers?: Partial<Record<BrowserSet, number>>
}

const CONTROL = /[\u0000-\u001f\u007f]/
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
/** The most JSON a device's capabilities hold, seeded or edited. */
const CAPABILITIES_MAX_JSON = 16 * 1024
const DIRECTIONS = ['download', 'upload', 'both']
const VALUE_PLACEHOLDERS = [
  'mbit',
  'lossPct',
  'latencyMs',
  'jitterMs',
  'direction',
  'deviceId',
]
const ANY_PLACEHOLDER = /\$\{([^}]*)\}|\{\{secret:([^}]*)\}\}/g

/** A device's local id: 1–128 characters, no `@` and no control character. */
export function deviceId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value === '' ||
    value.length > 128 ||
    value.includes('@') ||
    CONTROL.test(value)
  )
    throw new NodeDevicesRefusal(
      "A device's id is 1–128 characters, without @ or control characters",
    )
  return value
}

/** The secrets a call names, `{{secret:NAME}}`. */
export function secretsNamed(call: unknown): string[] {
  const names = new Set<string>()
  const walk = (value: unknown): void => {
    if (typeof value === 'string')
      for (const match of value.matchAll(/\{\{secret:([^}]*)\}\}/g))
        names.add(match[1]!)
    else if (Array.isArray(value)) value.forEach(walk)
    else if (value != null && typeof value === 'object')
      Object.values(value).forEach(walk)
  }
  walk(call)
  return [...names]
}

/** A placeholder check, as the engine's `checkPlaceholders`. */
function checkPlaceholders(text: string, where: string): void {
  for (const match of text.matchAll(/\$\{([^}]*)\}/g))
    if (!VALUE_PLACEHOLDERS.includes(match[1]!))
      throw new NodeDevicesRefusal(
        `${where}: unknown placeholder \${${match[1]}}; maestro-d fills \${mbit}, \${lossPct}, \${latencyMs}, \${jitterMs}, \${direction} and \${deviceId}`,
      )
  const secrets = [...text.matchAll(/\{\{secret:([^}]*)\}\}/g)]
  for (const match of secrets)
    if (!SECRET_NAME.test(match[1]!))
      throw new NodeDevicesRefusal(
        `${where}: secret name ${JSON.stringify(match[1])} in {{secret:…}} is not A-Z, 0-9 and _ starting with a letter`,
      )
  if (text.split('{{secret:').length - 1 !== secrets.length)
    throw new NodeDevicesRefusal(`${where}: a {{secret: has no closing }}`)
}

function checkBody(value: unknown, where: string): void {
  if (typeof value === 'string') checkPlaceholders(value, where)
  else if (Array.isArray(value)) for (const v of value) checkBody(v, where)
  else if (value != null && typeof value === 'object')
    for (const v of Object.values(value)) checkBody(v, where)
}

/** One shaping call, as the engine's `validateCall` checks it. */
function shapingCall(raw: unknown, name: string, isSet: boolean): ShapingCall {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw))
    throw new NodeDevicesRefusal(`${name} is a call object`)
  const call = raw as Record<string, unknown>
  for (const field of Object.keys(call))
    if (
      ![
        'method',
        'url',
        'headers',
        'body',
        'directionValues',
        'insecureSkipVerify',
      ].includes(field)
    )
      throw new NodeDevicesRefusal(`${name} has no field ${field.slice(0, 40)}`)
  const method = call.method
  if (typeof method !== 'string' || !HTTP_METHODS.includes(method))
    throw new NodeDevicesRefusal(
      `${name}: method ${JSON.stringify(method)} is not one of GET, POST, PUT, PATCH, DELETE`,
    )
  if (call.body !== undefined && (method === 'GET' || method === 'DELETE'))
    throw new NodeDevicesRefusal(`${name}: a ${method} call has no body`)
  if (typeof call.url !== 'string')
    throw new NodeDevicesRefusal(`${name}: url is a string`)
  const url = call.url
  checkPlaceholders(url, `${name}: url`)
  const rest = url.includes('://') ? url.slice(url.indexOf('://') + 3) : ''
  const host = rest.split(/[/?#]/)[0] ?? ''
  if (host.includes('${') || host.includes('{{secret:'))
    throw new NodeDevicesRefusal(
      `${name}: placeholders belong in the url's path or query string, not the host`,
    )
  let parsed: URL | undefined
  try {
    parsed = new URL(url.replace(ANY_PLACEHOLDER, '0'))
  } catch {
    parsed = undefined
  }
  if (
    parsed == null ||
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.host === ''
  )
    throw new NodeDevicesRefusal(
      `${name}: url is not an absolute http or https URL`,
    )
  const out: ShapingCall = { method, url }
  if (call.headers != null) {
    if (typeof call.headers !== 'object' || Array.isArray(call.headers))
      throw new NodeDevicesRefusal(`${name}: headers map names to values`)
    const headers: Record<string, string> = {}
    for (const [header, value] of Object.entries(call.headers)) {
      if (typeof value !== 'string')
        throw new NodeDevicesRefusal(`${name}: header ${header} is a string`)
      checkPlaceholders(value, `${name}: header ${header}`)
      headers[header] = value
    }
    out.headers = headers
  }
  if (call.body !== undefined) {
    checkBody(call.body, `${name}: body`)
    out.body = call.body
  }
  if (call.directionValues != null) {
    if (!isSet)
      throw new NodeDevicesRefusal(
        'directionValues belongs on setTrafficShape only',
      )
    if (
      typeof call.directionValues !== 'object' ||
      Array.isArray(call.directionValues)
    )
      throw new NodeDevicesRefusal(
        `${name}: directionValues maps directions to values`,
      )
    const values: Record<string, string> = {}
    for (const [direction, value] of Object.entries(call.directionValues)) {
      if (!DIRECTIONS.includes(direction))
        throw new NodeDevicesRefusal(
          `${name}: directionValues key ${JSON.stringify(direction)} is not one of download, upload, both`,
        )
      if (typeof value !== 'string')
        throw new NodeDevicesRefusal(
          `${name}: directionValues.${direction} is a string`,
        )
      values[direction] = value
    }
    out.directionValues = values
  }
  if (call.insecureSkipVerify != null) {
    if (typeof call.insecureSkipVerify !== 'boolean')
      throw new NodeDevicesRefusal(
        `${name}: insecureSkipVerify is true or false`,
      )
    if (call.insecureSkipVerify) out.insecureSkipVerify = true
  }
  return out
}

/**
 * A device's traffic shaping: both calls, each as the engine's rules check
 * it, and every `{{secret:NAME}}` naming a secret `known` holds.
 */
export function deviceShaping(
  raw: unknown,
  known: (name: string) => boolean,
): DeviceShaping {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw))
    throw new NodeDevicesRefusal(
      'shaping is {setTrafficShape, resetTrafficShape}',
    )
  const value = raw as Record<string, unknown>
  for (const field of Object.keys(value))
    if (field !== 'setTrafficShape' && field !== 'resetTrafficShape')
      throw new NodeDevicesRefusal(`shaping has no field ${field.slice(0, 40)}`)
  if (value.setTrafficShape == null)
    throw new NodeDevicesRefusal(
      'shaping has resetTrafficShape but no setTrafficShape',
    )
  if (value.resetTrafficShape == null)
    throw new NodeDevicesRefusal(
      'shaping has setTrafficShape but no resetTrafficShape',
    )
  const shaping: DeviceShaping = {
    setTrafficShape: shapingCall(
      value.setTrafficShape,
      'setTrafficShape',
      true,
    ),
    resetTrafficShape: shapingCall(
      value.resetTrafficShape,
      'resetTrafficShape',
      false,
    ),
  }
  for (const name of secretsNamed(shaping))
    if (!known(name))
      throw new NodeDevicesRefusal(
        `Secret ${name} is not in Test secrets; add it there first`,
      )
  return shaping
}

/**
 * A shared device's traffic shaping as a manager saves it: a paired
 * conditioner, `{"conditioner": <id>}`, or its own two calls
 * (`deviceShaping`).
 */
export function nodeShaping(
  raw: unknown,
  known: (name: string) => boolean,
  paired: (id: number) => boolean,
): NodeShaping {
  if (
    raw != null &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    'conditioner' in raw
  ) {
    const value = raw as Record<string, unknown>
    for (const field of Object.keys(value))
      if (field !== 'conditioner')
        throw new NodeDevicesRefusal(
          `shaping {conditioner} has no field ${field.slice(0, 40)}`,
        )
    const id = value.conditioner
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)
      throw new NodeDevicesRefusal(
        "shaping's conditioner is a paired conditioner's id, a whole number",
      )
    if (!paired(id))
      throw new NodeDevicesRefusal(
        `Conditioner ${id} is not paired; pick a paired conditioner`,
      )
    return { conditioner: id }
  }
  return deviceShaping(raw, known)
}

/** A query string part decoded, or as it stands when it does not decode. */
function decodeLoosely(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '))
  } catch {
    return text
  }
}

const CREDENTIAL_NAME =
  /authorization|cookie|token|secret|password|passwd|api[-_]?key|^key$/i

/**
 * Whether a shaping call carries a credential as written (a seeded call
 * from a maestro-d configuration): a credential-like header or query
 * parameter whose value is more than placeholders.
 */
export function literalCredential(shaping: NodeShaping | undefined): boolean {
  if (shaping == null || isConditionerShaping(shaping)) return false
  const literal = (value: string): boolean =>
    value
      .replace(ANY_PLACEHOLDER, '')
      .replace(/^(Bearer|Basic|Token)\s*/i, '')
      .trim() !== ''
  for (const call of [shaping.setTrafficShape, shaping.resetTrafficShape]) {
    for (const [header, value] of Object.entries(call.headers ?? {}))
      if (CREDENTIAL_NAME.test(header) && literal(value)) return true
    // The query as written, placeholders kept; a part that does not
    // decode (a literal `%`) is read as it stands.
    const query = call.url.split('#')[0]!.split('?').slice(1).join('?')
    for (const part of query === '' ? [] : query.split('&')) {
      const at = part.indexOf('=')
      const name = decodeLoosely(at < 0 ? part : part.slice(0, at))
      const value = at < 0 ? '' : decodeLoosely(part.slice(at + 1))
      if (CREDENTIAL_NAME.test(name) && literal(value)) return true
    }
  }
  return false
}

const asSeedAnswer = asObject({
  seed: asEither(
    asNull,
    asObject({
      source: asValue('maestro-d', 'mason', 'none'),
      shareLocal: asOptional((v: unknown) => v === true, false),
      devices: asOptional(
        asArray((v: unknown) => v as SeedDevice),
        [],
      ),
      installAppHosts: asOptional(
        asArray((v: unknown) => String(v)),
        [],
      ),
      skipped: asOptional(
        asArray((v: unknown) => String(v)),
        [],
      ),
    }),
  ),
  devices: asOptional(asArray((v: unknown) => v as SeedDevice)),
})

/** The browsers of a node a browser pool owns, as `NodeDevices` pushes them. */
export interface PoolBrowsers {
  /** The pool's name, which the node's browsers view names. */
  pool: string
  /** Each set's count, pushed in place of the node's own settings. */
  counts: BrowserCounts
  /** The longest lease its engine may grant, under the cluster's. */
  leaseMaxSeconds?: number
  /** How far ahead a reservation may start, under the cluster's. */
  reservationLeadSeconds?: number
}

/** A link's answer as the applied state. */
const asAppliedAnswer = asObject({
  revision: (v: unknown): number => Number(v),
  appliedAt: (v: unknown): number => Number(v),
  /** What the node left alone, such as a `computer.json` changed locally. */
  warning: asOptional((v: unknown): string => String(v)),
})

/** How long a node may take to end a call's leases: each lease's teardown runs first. */
const HOLDER_CALL_TIMEOUT_MS = 300_000
/** The most calls a node has at once; a later one waits for its turn. */
export const HOLDER_CALLS = 8

/** One node's part of a reap: a caller's holder sessions whose leases it ends. */
export interface HolderCall {
  node: string
  sub: string
  holderIds: string[]
}

/**
 * Where a call stands: `ended`, its node answered; `ending`, its node is
 * still ending the leases; `unreached`, the node got no call or failed.
 */
export interface HolderCallResult extends HolderCall {
  state: 'ended' | 'ending' | 'unreached'
  /** The lease ids ended. */
  ended: string[]
  /** How many leases each session had there. */
  holders: Record<string, number>
  /**
   * The call's sessions to ask the node for again: all of them until it has
   * answered, then those with a lease that did not end.
   */
  owed: string[]
}

const asHolderCallAnswer = asObject({
  ended: asArray(asString),
  holders: asObject(asNumber),
  owed: asArray(asString),
  failed: asArray(asString),
})

/**
 * Every node's device configuration on the master: the `node_devices` and
 * `node_engines` rows, the API that edits them, each node's last discovery
 * report, the push of a node's whole configuration over its link (at
 * connect and within the debounce of every change) and its applied state,
 * and the first-boot seed a node shared through its maestro-d hub. The
 * master's own engine is configured under the master's fingerprint, in
 * process.
 */
export class NodeDevices {
  private local: LocalTestDevices | undefined
  private readonly revisions = new Map<string, number>()
  private readonly applied = new Map<string, NodeDevicesApplied>()
  private readonly notices = new Map<string, string>()
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly retries = new Map<string, NodeJS.Timeout>()
  private readonly inFlight = new Map<string, Promise<void>>()
  private readonly reports = new Map<string, DiscoveredDevice[]>()
  /** Each node's host capture permission, from its last report that carried one. */
  private readonly captures = new Map<string, CapturePermissionView>()
  /** Each node's browser probe, from its last report that carried one. */
  private readonly browserProbes = new Map<string, BrowserProbe>()
  /** Each node's last finished probe (not `checking`), which a node that goes away while checking falls back to. */
  private readonly finishedProbes = new Map<string, BrowserProbe>()
  /**
   * Each node's physical iPhones and iPads as last reported, kept while one
   * is briefly away: `missingSince` is when a report first left it out, and
   * it is dropped `IPHONE_GONE_MS` later.
   */
  private readonly iphones = new Map<
    string,
    Map<string, { device: DiscoveredDevice; missingSince?: number }>
  >()
  private readonly iphoneTimers = new Map<string, NodeJS.Timeout>()
  /**
   * The capabilities each node reported in its latest `testDevices.discovered`
   * (`conditionerShaping`), kept in memory.
   */
  private readonly features = new Map<string, Set<string>>()
  /**
   * The conditioners each node's relay still has addresses shaped on, from
   * its latest report: the node keeps their credentials and its key stays
   * allowed there until it has cleared them, even once no device's shaping
   * names that conditioner.
   */
  private readonly shapedOn = new Map<string, number[]>()
  /** Nodes whose push waits for their first report's features (FEATURES_WAIT_MS). */
  private readonly featuresWait = new Map<string, NodeJS.Timeout>()
  /** Nodes whose seed was settled on their current link: pushes may go. */
  private readonly ready = new Set<string>()
  /** The holder sessions each node is ending leases of now, or will in its turn: it gets no second call for one. */
  private readonly holderCalls = new Map<string, Set<string>>()
  /** Each node's calls that run (`running`), and what starts each one waiting for its turn. */
  private readonly holderTurns = new Map<
    string,
    { running: number; waiting: Array<() => void> }
  >()
  /** Nodes whose masond is too old to end a holder session's leases, until each reconnects. */
  private readonly oldNodes = new Set<string>()
  private listening = false
  private stopped = false
  constructor(
    private readonly options: {
      master: MasterDatabase
      registry: NodeRegistry
      settings: Settings
      /** The master's own fingerprint, which configures its own engine. */
      fingerprint: string
      /** The master's own name and mesh name, for its view. */
      own: () => { name: string; meshName?: string }
      /** WebDriverAgent's team and bundle id for a node that shares an iPhone. */
      wda?: (
        fingerprint: string,
      ) => { teamId: string; bundleId?: string } | undefined
      /** WebDriverAgent's status for a node's view. */
      wdaStatus?: (fingerprint: string) => WdaStatus | undefined
      /** A node applied a push: WebDriverAgent's signing follows it. */
      pushed?: (fingerprint: string) => void
      /** The web address a worker reported, which a device ticket opens. */
      workerWeb?: (fingerprint: string) => { url: string } | undefined
      /**
       * The paired UDM conditioners: whether an id is one, and a node's
       * credentials for it (its derived key, never the root key).
       */
      conditioners?: {
        paired: (id: number) => boolean
        credentials: (
          id: number,
          fingerprint: string,
        ) => PushedConditioner | undefined
      }
      log: (line: string) => void
      /** A node's relay reported other conditioners it has addresses shaped on: their key lists may change. */
      shapedOnChanged?: () => void
      /** `IPHONE_GONE_MS`; a test shortens it. */
      iphoneGoneMs?: number
      /**
       * The browsers of a node a browser pool owns, read at each push
       * (`push` true) and for its view: its pool's counts (zero once the
       * pool is gone, while it drains or near its end) in place of the
       * node's own settings, and caps on its leases and reservations;
       * undefined for any other node.
       */
      poolBrowsers?: (
        fingerprint: string,
        push?: boolean,
      ) => PoolBrowsers | undefined
      /**
       * A node reported a finished probe (`ok`, `noBrowser`, `failed`),
       * once each: a report that repeats its last one does not call it.
       */
      probed?: (fingerprint: string, probe: BrowserProbe) => void
    },
  ) {}

  private get db(): MasterDatabase['db'] {
    return this.options.master.db
  }
  private now(): number {
    return this.options.master.now()
  }

  /** Follows the registry: a link up asks the seed and pushes; a removal forgets the node. */
  listen(): void {
    if (this.listening) return
    this.listening = true
    const registry = this.options.registry
    registry.on('connected', (fingerprint: string, link: Link) => {
      // It may be back with a newer version.
      this.oldNodes.delete(fingerprint)
      void this.linkUp(fingerprint, link)
    })
    registry.on('disconnected', (fingerprint: string) => {
      if (fingerprint !== this.options.fingerprint)
        this.ready.delete(fingerprint)
      // A check cannot end while its node is away: its view goes back to
      // the last finished probe rather than read `checking` until it
      // reconnects.
      if (this.browserProbes.get(fingerprint)?.state === 'checking') {
        const finished = this.finishedProbes.get(fingerprint)
        if (finished == null) this.browserProbes.delete(fingerprint)
        else this.browserProbes.set(fingerprint, finished)
      }
    })
    registry.on('removed', (fingerprint: string) => {
      if (fingerprint === this.options.fingerprint) return
      this.forget(fingerprint)
    })
  }

  stop(): void {
    this.stopped = true
    for (const timer of [
      ...this.timers.values(),
      ...this.retries.values(),
      ...this.iphoneTimers.values(),
      ...this.featuresWait.values(),
    ])
      clearTimeout(timer)
    this.featuresWait.clear()
    this.timers.clear()
    this.retries.clear()
    this.iphoneTimers.clear()
  }

  private forget(fingerprint: string): void {
    clearTimeout(this.timers.get(fingerprint))
    clearTimeout(this.retries.get(fingerprint))
    this.timers.delete(fingerprint)
    this.retries.delete(fingerprint)
    this.revisions.delete(fingerprint)
    this.applied.delete(fingerprint)
    this.notices.delete(fingerprint)
    this.reports.delete(fingerprint)
    this.captures.delete(fingerprint)
    this.features.delete(fingerprint)
    this.shapedOn.delete(fingerprint)
    clearTimeout(this.featuresWait.get(fingerprint))
    this.featuresWait.delete(fingerprint)
    this.oldNodes.delete(fingerprint)
    this.browserProbes.delete(fingerprint)
    this.finishedProbes.delete(fingerprint)
    this.iphones.delete(fingerprint)
    clearTimeout(this.iphoneTimers.get(fingerprint))
    this.iphoneTimers.delete(fingerprint)
    this.ready.delete(fingerprint)
  }

  /** The master's own engine's WebDriverAgent build, when it runs one that can build. */
  localWdaBuild():
    | ((request: WdaBuildRequest) => Promise<unknown>)
    | undefined {
    const local = this.local
    if (local?.wdaBuild == null) return undefined
    return async (request) => await local.wdaBuild!(request)
  }

  /**
   * The physical iPhones and iPads a node shares (offered), as its reports
   * showed them: those WebDriverAgent is built for. One missing from the
   * reports stays for `IPHONE_GONE_MS` (a cable replugged, a reboot), then
   * is dropped (unplugged for good).
   */
  sharedIphones(fingerprint: string): DiscoveredDevice[] {
    const seen = this.iphones.get(fingerprint)
    if (seen == null || seen.size === 0) return []
    const offered = new Set(
      this.rows(fingerprint)
        .filter((row) => row.unshare_after_lease === 0)
        .map((row) => row.device),
    )
    return [...seen.values()]
      .map((entry) => entry.device)
      .filter((device) => offered.has(device.id))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  private get iphoneGoneMs(): number {
    return this.options.iphoneGoneMs ?? IPHONE_GONE_MS
  }

  /**
   * Drops the iPhones missing for `IPHONE_GONE_MS`, schedules a push when
   * the shared iPhones are no longer `before` (the push names the team, and
   * WebDriverAgent's check follows it), and wakes again when the next
   * missing one is due to go.
   */
  private iphonesChanged(fingerprint: string, before: string): void {
    const seen = this.iphones.get(fingerprint)
    const gone = this.now() - this.iphoneGoneMs
    let next: number | undefined
    for (const [id, entry] of seen ?? []) {
      if (entry.missingSince == null) continue
      if (entry.missingSince <= gone) seen!.delete(id)
      else next = Math.min(next ?? Infinity, entry.missingSince - gone)
    }
    const shape = this.iphoneShape(fingerprint)
    if (shape !== before) this.schedulePush(fingerprint)
    clearTimeout(this.iphoneTimers.get(fingerprint))
    this.iphoneTimers.delete(fingerprint)
    if (next == null || this.stopped) return
    const timer = setTimeout(() => {
      this.iphoneTimers.delete(fingerprint)
      this.iphonesChanged(fingerprint, shape)
    }, next + 1)
    timer.unref()
    this.iphoneTimers.set(fingerprint, timer)
  }

  private iphoneShape(fingerprint: string): string {
    return JSON.stringify(
      this.sharedIphones(fingerprint).map((device) => [
        device.id,
        device.osVersion ?? '',
      ]),
    )
  }

  /** The master's own engine: its seed is adopted, then it gets its configuration. */
  async attachLocal(local: LocalTestDevices): Promise<void> {
    this.local = local
    const own = this.options.fingerprint
    this.ready.delete(own)
    if (!(await this.adoptSeed(own, async () => await local.seed()))) {
      this.retry(
        own,
        () => this.local === local,
        async () => {
          await this.attachLocal(local)
        },
      )
      return
    }
    if (this.local !== local) return
    this.ready.add(own)
    await this.push(own)
  }

  /**
   * A node's link up (after `node.configure`): its seed is asked once, then
   * its whole configuration is pushed. The in-process co-worker is the
   * master's own engine, configured in process instead.
   */
  async linkUp(fingerprint: string, link: Link): Promise<void> {
    if (this.stopped || fingerprint === this.options.fingerprint) return
    const node = this.options.registry.get(fingerprint)
    if (node == null || node.host === IN_PROCESS) return
    this.ready.delete(fingerprint)
    const current = (): boolean =>
      !this.stopped && this.options.registry.link(fingerprint) === link
    const settled = await this.adoptSeed(
      fingerprint,
      async () => await link.request('testDevices.seed', {}),
    )
    if (!current()) return
    if (!settled) {
      this.retry(fingerprint, current, async () => {
        await this.linkUp(fingerprint, link)
      })
      return
    }
    this.ready.add(fingerprint)
    if (this.awaitFeatures(fingerprint)) return
    await this.push(fingerprint)
  }

  /**
   * Holds back the push of a node whose devices name a conditioner until
   * its first report says whether it turns them into relay calls (or
   * FEATURES_WAIT_MS passes), so a master restart never pushes such a node
   * its devices unshaped and without its conditioner credentials. False
   * when there is nothing to wait for.
   */
  private awaitFeatures(fingerprint: string): boolean {
    if (this.featuresWait.has(fingerprint)) return true
    if (this.features.has(fingerprint)) return false
    const names = this.rows(fingerprint).some(
      (row) =>
        row.shaping != null && isConditionerShaping(JSON.parse(row.shaping)),
    )
    if (!names) return false
    const timer = setTimeout(() => {
      this.featuresWait.delete(fingerprint)
      void this.push(fingerprint)
    }, FEATURES_WAIT_MS)
    timer.unref()
    this.featuresWait.set(fingerprint, timer)
    return true
  }

  private retry(
    fingerprint: string,
    current: () => boolean,
    run: () => Promise<void>,
  ): void {
    clearTimeout(this.retries.get(fingerprint))
    const timer = setTimeout(() => {
      this.retries.delete(fingerprint)
      if (current()) void run()
    }, SEED_RETRY_MS)
    timer.unref()
    this.retries.set(fingerprint, timer)
  }

  private rows(fingerprint: string): Row[] {
    return this.db
      .prepare('SELECT * FROM node_devices WHERE node=? ORDER BY device')
      .all(fingerprint) as unknown as Row[]
  }

  private engineSettings(fingerprint: string): EngineSettings {
    const row = this.db
      .prepare('SELECT settings FROM node_engines WHERE node=?')
      .get(fingerprint) as { settings: string } | undefined
    if (row == null) return {}
    try {
      return JSON.parse(row.settings) as EngineSettings
    } catch {
      return {}
    }
  }

  private saveEngine(fingerprint: string, settings: EngineSettings): void {
    this.db
      .prepare(
        'INSERT INTO node_engines(node,settings,updated_at) VALUES(?,?,?) ON CONFLICT(node) DO UPDATE SET settings=excluded.settings,updated_at=excluded.updated_at',
      )
      .run(fingerprint, JSON.stringify(settings), this.now())
  }

  /** The `testDevices` area as stored, with its defaults. */
  private setting(): TestDevicesSetting {
    return {
      ...TEST_DEVICES_DEFAULTS,
      ...(this.options.settings.value('testDevices') as
        | Partial<TestDevicesSetting>
        | undefined),
    }
  }

  private secrets(): ReturnType<typeof storedTestSecrets> {
    return storedTestSecrets(this.options.settings.value('testSecrets'))
  }

  /**
   * Asks a node for its first-boot seed, once: only while it has no rows
   * and its `node_engines` row has no `seedAsked`. A seed's devices become
   * its rows, with one `testDevices.seed` audit row, and its install hosts
   * join the cluster's. Answers false when the node could not answer, so
   * nothing is pushed over what it shares. A node one release behind has no
   * `testDevices.seed` (`not_allowed`): nothing is recorded for it, so its
   * seed is asked at its first link up once it is upgraded; its push answers
   * the same `not_allowed`, which is the older-node notice.
   */
  async adoptSeed(
    fingerprint: string,
    ask: () => Promise<unknown>,
  ): Promise<boolean> {
    if (this.rows(fingerprint).length > 0) return true
    if (this.engineSettings(fingerprint).seedAsked === true) return true
    let answer: ReturnType<typeof asSeedAnswer>
    try {
      answer = asSeedAnswer(await ask())
    } catch (error) {
      if (error instanceof LinkError && error.code === 'not_allowed')
        return true
      this.options.log(
        `testDevices: could not read the seed of ${fingerprint}: ${(error as Error)?.message ?? String(error)}`,
      )
      return false
    }
    const seed = answer.seed as TestDevicesSeed | null
    const devices = this.seedDevices(answer.devices ?? seed?.devices ?? [])
    let hostsJoined = false
    this.options.master.transaction(() => {
      // Rows a manager added meanwhile win; a seed that shares nothing
      // changes nothing but the marker.
      if (
        this.rows(fingerprint).length > 0 ||
        seed == null ||
        (devices.length === 0 && seed.installAppHosts.length === 0)
      ) {
        this.saveEngine(fingerprint, {
          ...this.engineSettings(fingerprint),
          seedAsked: true,
        })
        return
      }
      const now = this.now()
      const insert = this.db.prepare(
        'INSERT OR IGNORE INTO node_devices(node,device,name,description,capabilities,shaping,lease_max_seconds,unshare_after_lease,created_at,updated_at) VALUES(?,?,NULL,?,?,?,?,0,?,?)',
      )
      for (const device of devices)
        insert.run(
          fingerprint,
          device.id,
          device.description ?? '',
          device.capabilities == null
            ? null
            : JSON.stringify(device.capabilities),
          device.shaping == null ? null : JSON.stringify(device.shaping),
          device.leaseMaxSeconds ?? null,
          now,
          now,
        )
      const hosts = seed.installAppHosts.flatMap((host, i) => {
        try {
          return [installAppHost(host, i)]
        } catch {
          return []
        }
      })
      if (hosts.length > 0) {
        const setting = this.setting()
        const union = [...new Set([...setting.installAppHosts, ...hosts])]
        if (union.length !== setting.installAppHosts.length) {
          this.db
            .prepare(
              'INSERT INTO settings(area,value,updated_at,updated_by) VALUES(?,?,?,?) ON CONFLICT(area) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by',
            )
            .run(
              'testDevices',
              JSON.stringify({ ...setting, installAppHosts: union }),
              now,
              `node:${fingerprint}`,
            )
          hostsJoined = true
        }
      }
      this.saveEngine(fingerprint, {
        ...this.engineSettings(fingerprint),
        seedAsked: true,
      })
      this.options.master.audit(
        { role: 'admin', label: `node:${fingerprint}` },
        'testDevices.seed',
        fingerprint,
      )
    })
    // The cluster's install hosts changed, as the area's `changed` hook
    // would push them: every other node gets them too (this one is pushed
    // by its caller once it is ready).
    if (hostsJoined) this.pushAll()
    if (seed != null && (devices.length > 0 || seed.skipped.length > 0)) {
      this.options.log(
        `testDevices: ${fingerprint} shares ${devices.length} device(s) from its ${seed.source === 'mason' ? 'earlier Mason' : 'maestro-d hub'}${seed.skipped.length === 0 ? '' : `; skipped ${seed.skipped.join(', ')}`}`,
      )
    }
    return true
  }

  /** A seed's devices as rows may hold them: each field checked, one that fails dropped. */
  private seedDevices(raw: SeedDevice[]): SeedDevice[] {
    const out: SeedDevice[] = []
    for (const entry of raw.slice(0, 500)) {
      let id: string
      try {
        id = deviceId(entry?.id)
      } catch {
        continue
      }
      const device: SeedDevice = { id }
      if (typeof entry.description === 'string')
        device.description = entry.description.slice(0, 500)
      if (
        entry.capabilities != null &&
        typeof entry.capabilities === 'object' &&
        !Array.isArray(entry.capabilities)
      ) {
        if (JSON.stringify(entry.capabilities).length <= CAPABILITIES_MAX_JSON)
          device.capabilities = entry.capabilities
        else
          this.options.log(
            `testDevices: the seeded capabilities of ${id} were dropped: over ${CAPABILITIES_MAX_JSON / 1024} KB of JSON`,
          )
      }
      if (entry.shaping != null)
        try {
          // A seeded call keeps a literal credential as written.
          device.shaping = deviceShaping(entry.shaping, () => true)
        } catch (error) {
          this.options.log(
            `testDevices: the seeded shaping of ${id} was dropped: ${(error as Error).message}`,
          )
        }
      if (
        typeof entry.leaseMaxSeconds === 'number' &&
        Number.isInteger(entry.leaseMaxSeconds) &&
        entry.leaseMaxSeconds >= 60
      )
        device.leaseMaxSeconds = entry.leaseMaxSeconds
      out.push(device)
    }
    return out
  }

  /** Whether a node turns `{conditioner}` shaping into relay calls: the master's own engine, or a node that reported it. */
  conditionerShaping(fingerprint: string): boolean {
    return (
      fingerprint === this.options.fingerprint ||
      this.features.get(fingerprint)?.has(CONDITIONER_SHAPING_FEATURE) === true
    )
  }

  /**
   * The shaping a device is pushed with: a `{conditioner}` form goes only
   * to a node that has the feature and only while that conditioner is
   * paired; otherwise the device is pushed unshaped, and `why` says so.
   */
  private pushedShaping(
    fingerprint: string,
    row: Row,
  ): { shaping?: NodeShaping; conditioner?: number; why?: string } {
    if (row.shaping == null) return {}
    const shaping = JSON.parse(row.shaping) as NodeShaping
    if (!isConditionerShaping(shaping)) return { shaping }
    const id = shaping.conditioner
    if (!this.conditionerShaping(fingerprint))
      return { why: this.gateNotice(fingerprint) }
    if (this.options.conditioners?.paired(id) !== true)
      return { why: `conditioner ${id} is not paired` }
    return { shaping, conditioner: id }
  }

  private gateNotice(fingerprint: string): string {
    const version = this.options.registry.get(fingerprint)?.version ?? '?'
    return `This node runs Mason ${version}; conditioner shaping applies after it is upgraded`
  }

  /**
   * Why the node's devices are pushed without their shaping: the
   * older-node notice for the node (one whose masond reported no
   * `conditionerShaping`), and each device naming a conditioner that is
   * not paired.
   */
  shapingNotices(fingerprint: string): {
    node?: string
    devices: Record<string, string>
  } {
    const devices: Record<string, string> = {}
    let node: string | undefined
    for (const row of this.rows(fingerprint)) {
      const { why } = this.pushedShaping(fingerprint, row)
      if (why == null) continue
      if (this.conditionerShaping(fingerprint)) devices[row.device] = why
      // A node that has not reported since the master started may well be
      // up to date: it gets the older-node notice once it reports.
      else if (this.features.has(fingerprint)) node = why
    }
    return { ...(node == null ? {} : { node }), devices }
  }

  /** A node's whole configuration as it is pushed, `revision` included. */
  configFor(fingerprint: string, revision: number): TestDevicesConfig {
    const rows = this.rows(fingerprint)
    const setting = this.setting()
    const leaseMaxSeconds = setting.leaseMaxMinutes * 60
    const conditioners: Record<string, PushedConditioner> = {}
    const devices: PushedDevice[] = rows.map((row) => {
      const pushed = this.pushedShaping(fingerprint, row)
      if (
        pushed.conditioner != null &&
        conditioners[pushed.conditioner] == null
      ) {
        const credentials = this.options.conditioners?.credentials(
          pushed.conditioner,
          fingerprint,
        )
        if (credentials != null) conditioners[pushed.conditioner] = credentials
      }
      return {
        id: row.device,
        ...(row.name == null ? {} : { name: row.name }),
        ...(row.description === '' ? {} : { description: row.description }),
        ...(row.capabilities == null
          ? {}
          : {
              capabilities: JSON.parse(row.capabilities) as Record<
                string,
                unknown
              >,
            }),
        ...(pushed.shaping == null ? {} : { shaping: pushed.shaping }),
        ...(row.lease_max_seconds == null
          ? {}
          : {
              leaseMaxSeconds: Math.min(row.lease_max_seconds, leaseMaxSeconds),
            }),
        offered: row.unshare_after_lease === 0,
      }
    })
    const wda = this.options.wda?.(fingerprint)
    const engine = this.engineSettings(fingerprint)
    const owned = this.options.poolBrowsers?.(fingerprint, true)
    const browsers = effectiveCounts(
      owned == null ? defaultSettings(engine.browsers) : owned.counts,
    )
    const stored = this.secrets()
    const secrets: PushedSecrets = {}
    const screen = stored.screens[fingerprint]
    if (screen != null && rows.some((row) => row.device === COMPUTER_DEVICE))
      secrets.screen = screen
    const named = new Set(
      rows.flatMap((row) =>
        row.shaping == null ? [] : secretsNamed(JSON.parse(row.shaping)),
      ),
    )
    const shaping = Object.fromEntries(
      [...named]
        .sort()
        .filter((name) => stored.shaping[name] != null)
        .map((name) => [name, stored.shaping[name]!]),
    )
    if (Object.keys(shaping).length > 0) secrets.shaping = shaping
    // A conditioner the node's relay still has addresses shaped on keeps
    // its credentials after no device's shaping names it, so the lease's
    // end can clear them there.
    if (this.conditionerShaping(fingerprint))
      for (const id of this.shapedOn.get(fingerprint) ?? []) {
        if (conditioners[id] != null) continue
        const credentials = this.options.conditioners?.credentials(
          id,
          fingerprint,
        )
        if (credentials != null) conditioners[id] = credentials
      }
    if (Object.keys(conditioners).length > 0)
      secrets.conditioners = conditioners
    if (
      setting.aiChecks &&
      (stored.ai.jev != null || stored.ai.anthropic != null)
    )
      secrets.ai = { ...stored.ai }
    return {
      revision,
      devices,
      engine: {
        leaseMaxSeconds:
          owned?.leaseMaxSeconds == null
            ? leaseMaxSeconds
            : Math.min(leaseMaxSeconds, owned.leaseMaxSeconds),
        reservationLeadSeconds:
          owned?.reservationLeadSeconds == null
            ? setting.reservationLeadHours * 3600
            : Math.min(
                setting.reservationLeadHours * 3600,
                owned.reservationLeadSeconds,
              ),
        ...(wda == null ? {} : { wda }),
        installAppHosts: [...setting.installAppHosts],
        ...(setting.aiMaxBudgetUsdPerCall == null
          ? {}
          : { aiMaxBudgetUsdPerCall: setting.aiMaxBudgetUsdPerCall }),
      },
      ...(engine.adbPath == null ? {} : { adbPath: engine.adbPath }),
      ...(Object.keys(secrets).length === 0 ? {} : { secrets }),
      // A node with no browser gets the push it got before browsers were added.
      ...(Object.values(browsers).some((n) => n > 0) ? { browsers } : {}),
    }
  }

  /** Pushes a node's configuration within the debounce, once for a burst. */
  schedulePush(fingerprint: string): void {
    if (this.stopped || this.timers.has(fingerprint)) return
    const timer = setTimeout(() => {
      this.timers.delete(fingerprint)
      void this.push(fingerprint)
    }, PUSH_DEBOUNCE_MS)
    timer.unref()
    this.timers.set(fingerprint, timer)
  }

  /** Pushes every node that may be pushed (a cluster-wide setting changed). */
  pushAll(): void {
    for (const fingerprint of this.ready) this.schedulePush(fingerprint)
  }

  /** Pushes now, one push at a time per node; a node that is away waits for its link. */
  async push(fingerprint: string): Promise<void> {
    await this.pushQueued(fingerprint)
  }

  /**
   * Pushes now, as `push` does, and answers whether the node applied this
   * push: true only when it answered this push's revision with no error
   * (a warning names only a file it left in place, so the rest applied).
   * A node that is not ready, has no open link or waits for its features
   * is not pushed, and a push it refused or never answered is recorded:
   * each is false.
   */
  async pushApplied(fingerprint: string): Promise<boolean> {
    return await this.pushQueued(fingerprint)
  }

  private async pushQueued(fingerprint: string): Promise<boolean> {
    const previous = this.inFlight.get(fingerprint) ?? Promise.resolve()
    let applied = false
    // The push runs however the one before it ended: a failure there is
    // that caller's to see, not this push's to skip.
    const run = async (): Promise<void> => {
      applied = await this.pushNow(fingerprint)
    }
    const next = previous.then(run, run)
    this.inFlight.set(fingerprint, next)
    try {
      await next
    } finally {
      if (this.inFlight.get(fingerprint) === next)
        this.inFlight.delete(fingerprint)
    }
    return applied
  }

  /** One push; true when the node applied its revision. */
  private async pushNow(fingerprint: string): Promise<boolean> {
    if (
      this.stopped ||
      !this.ready.has(fingerprint) ||
      this.featuresWait.has(fingerprint)
    )
      return false
    const own = fingerprint === this.options.fingerprint
    const link = own ? undefined : this.options.registry.link(fingerprint)
    if (!own && link == null) return false
    if (own && this.local == null) return false
    const revision = (this.revisions.get(fingerprint) ?? 0) + 1
    this.revisions.set(fingerprint, revision)
    try {
      // The configuration is built from the stored rows: one that cannot
      // be built is the push's error, like an answer that refuses it.
      const body = this.configFor(fingerprint, revision)
      for (const [device, why] of Object.entries(
        this.shapingNotices(fingerprint).devices,
      ))
        this.options.log(
          `testDevices: ${fingerprint}/${device} is pushed without shaping: ${why}`,
        )
      const answer = asAppliedAnswer(
        own
          ? await this.local!.apply(body)
          : await link!.request('testDevices.config', body),
      )
      this.notices.delete(fingerprint)
      this.applied.set(fingerprint, {
        revision: answer.revision,
        at: answer.appliedAt,
        ...(answer.warning == null ? {} : { error: answer.warning }),
      })
      this.options.pushed?.(fingerprint)
      return answer.revision === revision
    } catch (error) {
      if (error instanceof LinkError && error.code === 'not_allowed') {
        const version = this.options.registry.get(fingerprint)?.version ?? '?'
        this.notices.set(
          fingerprint,
          `This node runs Mason ${version}; its configuration applies after it is upgraded`,
        )
        return false
      }
      if (error instanceof LinkError && error.code === 'closed') return false
      // Any other answer comes from a node that takes the push: the
      // older-node notice gives way to the error.
      this.notices.delete(fingerprint)
      this.applied.set(fingerprint, {
        revision,
        at: this.now(),
        error: (error as Error)?.message ?? String(error),
      })
      return false
    }
  }

  /** The nodes whose relay reported addresses shaped on the conditioner, by fingerprint. */
  nodesShapedOn(id: number): string[] {
    return [...this.shapedOn]
      .filter(([, ids]) => ids.includes(id))
      .map(([fingerprint]) => fingerprint)
      .sort()
  }

  /**
   * A node's discovery report: kept as its last, and a device waiting to
   * be unshared goes once the report shows it with neither a lease nor a
   * reservation, or no longer shows it: a device that is gone holds
   * nothing, and its row only withheld it.
   */
  discovered(fingerprint: string, params: unknown): void {
    const devices = (
      asMaybe(asObject({ devices: asArray(asUnknownDevice) }))(params)
        ?.devices ?? []
    )
      .filter((device): device is DiscoveredDevice => device != null)
      .slice(0, 1000)
    // The node's capabilities: one that now turns `{conditioner}` shaping
    // into relay calls gets the full form at once.
    const features = new Set(
      asMaybe(asObject({ features: asArray(asString) }))(params)?.features ??
        [],
    )
    const hadShaping = this.conditionerShaping(fingerprint)
    this.features.set(fingerprint, features)
    const waited = this.featuresWait.get(fingerprint)
    if (waited != null) {
      clearTimeout(waited)
      this.featuresWait.delete(fingerprint)
      this.schedulePush(fingerprint)
    } else if (
      hadShaping !== this.conditionerShaping(fingerprint) &&
      this.rows(fingerprint).some(
        (row) =>
          row.shaping != null && isConditionerShaping(JSON.parse(row.shaping)),
      )
    )
      this.schedulePush(fingerprint)
    // The conditioners its relay still has addresses shaped on: a change
    // pushes their credentials again, or no longer, and their key lists.
    const shapedOn = [
      ...new Set(
        (
          asMaybe(asObject({ shapedOn: asArray(asNumber) }))(params)
            ?.shapedOn ?? []
        ).filter((id) => Number.isSafeInteger(id)),
      ),
    ].sort((a, b) => a - b)
    const hadShapedOn = (this.shapedOn.get(fingerprint) ?? []).join(',')
    if (shapedOn.length === 0) this.shapedOn.delete(fingerprint)
    else this.shapedOn.set(fingerprint, shapedOn)
    if (hadShapedOn !== shapedOn.join(',')) {
      this.options.shapedOnChanged?.()
      this.schedulePush(fingerprint)
    }
    const before = this.iphoneShape(fingerprint)
    this.reports.set(fingerprint, devices)
    // An older node sends no capture; a malformed one is dropped, the devices kept.
    const capture = asMaybe(asObject({ capture: asCapturePermissionView }))(
      params,
    )?.capture
    if (capture == null) this.captures.delete(fingerprint)
    else this.captures.set(fingerprint, capture)
    // The same for the browser probe: an engine without one sends none.
    const probe = asMaybe(asObject({ browsers: asBrowserProbe }))(
      params,
    )?.browsers
    if (probe == null) {
      this.browserProbes.delete(fingerprint)
      this.finishedProbes.delete(fingerprint)
    } else {
      this.browserProbes.set(fingerprint, probe)
      if (probe.state !== 'checking') {
        const last = this.finishedProbes.get(fingerprint)
        this.finishedProbes.set(fingerprint, probe)
        if (last == null || JSON.stringify(last) !== JSON.stringify(probe))
          try {
            this.options.probed?.(fingerprint, probe)
          } catch (error) {
            this.options.log(
              `Recording ${fingerprint}'s browser probe failed: ${error instanceof Error ? error.message : String(error)}`,
            )
          }
      }
    }
    const seen =
      this.iphones.get(fingerprint) ??
      new Map<string, { device: DiscoveredDevice; missingSince?: number }>()
    const now = this.now()
    const reported = new Set<string>()
    for (const device of devices)
      if (device.platform === 'ios' && device.kind === 'device') {
        seen.set(device.id, { device })
        reported.add(device.id)
      }
    for (const [id, entry] of seen)
      if (!reported.has(id) && entry.missingSince == null)
        seen.set(id, { ...entry, missingSince: now })
    this.iphones.set(fingerprint, seen)
    // A shared iPhone appeared, changed its iOS or is gone: the push names the team.
    this.iphonesChanged(fingerprint, before)
    const waiting = this.rows(fingerprint).filter(
      (row) => row.unshare_after_lease === 1,
    )
    const free = waiting.filter((row) => {
      const found = devices.find((device) => device.id === row.device)
      return found == null || !held(found)
    })
    if (free.length === 0) return
    this.options.master.transaction(() => {
      const remove = this.db.prepare(
        'DELETE FROM node_devices WHERE node=? AND device=? AND unshare_after_lease=1',
      )
      for (const row of free) remove.run(fingerprint, row.device)
    })
    this.options.master.edited()
    this.schedulePush(fingerprint)
  }

  /** The master's link methods from workers and hosts: their discovery reports. */
  methods(): {
    events: Record<string, (params: unknown, link: Link) => void>
  } {
    return {
      events: {
        'testDevices.discovered': (params, link): void => {
          const fingerprint = link.peer?.fingerprint
          if (fingerprint == null) return
          const node = this.options.registry.get(fingerprint)
          if (node == null || this.options.registry.link(fingerprint) !== link)
            return
          this.discovered(fingerprint, params)
        },
      },
    }
  }

  /** The number of devices each node shares, in one read; a node with none is absent. */
  sharedCounts(): Map<string, number> {
    return new Map(
      (
        this.db
          .prepare(
            'SELECT node,count(*) AS n FROM node_devices WHERE unshare_after_lease=0 GROUP BY node',
          )
          .all() as Array<{ node: string; n: number }>
      ).map((row) => [row.node, row.n]),
    )
  }

  /** The first `<node>/<device>` whose shaping names a secret, if any. */
  usedBy(name: string): string | undefined {
    const rows = this.db
      .prepare(
        'SELECT node,device,shaping FROM node_devices WHERE shaping IS NOT NULL ORDER BY node,device',
      )
      .all() as Array<{ node: string; device: string; shaping: string }>
    const row = rows.find((entry) =>
      secretsNamed(JSON.parse(entry.shaping)).includes(name),
    )
    return row == null ? undefined : `${row.node}/${row.device}`
  }

  /** The node a route names: the master's own, or a paired node; 404 otherwise. */
  private target(fingerprint: string): NodeDevicesView['node'] {
    if (fingerprint === this.options.fingerprint) {
      const own = this.options.own()
      return {
        fingerprint,
        name: own.name,
        ...(own.meshName == null ? {} : { meshName: own.meshName }),
        role: 'master',
        connected: this.local != null,
        version: masonVersion,
      }
    }
    const node = this.options.registry.get(fingerprint)
    if (node == null || node.host === IN_PROCESS)
      throw new NodeDevicesRefusal('No node has that fingerprint', 404)
    return {
      fingerprint,
      name: node.name,
      ...(node.meshName == null ? {} : { meshName: node.meshName }),
      role: node.role,
      connected: node.connected,
      version: node.version,
    }
  }

  private deviceView(row: Row): NodeDevice {
    const shaping =
      row.shaping == null ? undefined : (JSON.parse(row.shaping) as NodeShaping)
    return {
      id: row.device,
      ...(row.name == null ? {} : { name: row.name }),
      description: row.description,
      ...(row.capabilities == null
        ? {}
        : {
            capabilities: JSON.parse(row.capabilities) as Record<
              string,
              unknown
            >,
          }),
      ...(shaping == null ? {} : { shaping }),
      ...(row.lease_max_seconds == null
        ? {}
        : { leaseMaxSeconds: row.lease_max_seconds }),
      unshareAfterLease: row.unshare_after_lease === 1,
      ...(literalCredential(shaping) ? { literalCredential: true } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  /** `GET /api/v2/nodes/:fingerprint/devices`. */
  view(fingerprint: string): NodeDevicesView {
    const node = this.target(fingerprint)
    const rows = this.rows(fingerprint)
    const shared = new Set(
      rows.filter((row) => row.unshare_after_lease === 0).map((r) => r.device),
    )
    const engine = this.engineSettings(fingerprint)
    const notice = this.notices.get(fingerprint)
    const applied = this.applied.get(fingerprint) ?? null
    const wda = this.options.wdaStatus?.(fingerprint)
    const capture = this.captureView(fingerprint)
    const shapingNotices = this.shapingNotices(fingerprint)
    const shown = notice ?? shapingNotices.node
    return {
      node,
      shared: rows.map((row) => this.deviceView(row)),
      discovered: (this.reports.get(fingerprint) ?? []).map((device) => ({
        ...device,
        shared: shared.has(device.id),
      })),
      engine: engine.adbPath == null ? {} : { adbPath: engine.adbPath },
      applied,
      pending: this.pending(fingerprint, node.connected),
      ...(shown == null ? {} : { notice: shown }),
      ...(Object.keys(shapingNotices.devices).length === 0
        ? {}
        : { deviceNotices: shapingNotices.devices }),
      ...(wda == null ? {} : { wda }),
      ...(capture == null ? {} : { capture }),
      browsers: this.browsersView(fingerprint).total,
    }
  }

  /** Whether a change waits for the node: it is away, or its last push has no answer yet. */
  private pending(fingerprint: string, connected: boolean): boolean {
    const applied = this.applied.get(fingerprint)
    return (
      !connected ||
      this.timers.has(fingerprint) ||
      this.inFlight.has(fingerprint) ||
      !this.ready.has(fingerprint) ||
      // A node that cannot take the push (the older-node notice) is not
      // waiting for it: the notice says what happens, and its next push
      // once it is upgraded clears the notice.
      (!this.notices.has(fingerprint) &&
        (applied?.revision ?? 0) < (this.revisions.get(fingerprint) ?? 0))
    )
  }

  /** A node's last finished probe this master has seen, not `checking`. */
  finishedProbe(fingerprint: string): BrowserProbe | undefined {
    return this.finishedProbes.get(fingerprint)
  }

  /** `GET /api/v2/nodes/:fingerprint/browsers`. */
  browsersView(fingerprint: string): NodeBrowsersView {
    const node = this.target(fingerprint)
    const probe = this.browserProbes.get(fingerprint) ?? null
    const owned = this.options.poolBrowsers?.(fingerprint)
    const sets =
      owned == null
        ? defaultSettings(this.engineSettings(fingerprint).browsers)
        : defaultSettings(owned.counts)
    const supported = supportedSets(probe)
    const notice = this.notices.get(fingerprint)
    return {
      node,
      ...(owned == null ? {} : { pool: owned.pool }),
      probe,
      sets,
      supported,
      withdrawn: withdrawnSets(sets, supported, probe),
      total: Object.values(effectiveCounts(sets, supported)).reduce(
        (sum, n) => sum + n,
        0,
      ),
      applied: this.applied.get(fingerprint) ?? null,
      pending: this.pending(fingerprint, node.connected),
      ...(notice == null ? {} : { notice }),
    }
  }

  /**
   * `PUT /api/v2/nodes/:fingerprint/browsers`: every set's setting, checked
   * against the node's last probe, saved with one audit row, then pushed.
   */
  setBrowsers(
    actor: Actor,
    fingerprint: string,
    body: unknown,
  ): NodeBrowsersView {
    const node = this.target(fingerprint)
    // Its pool's counts are pushed in place of its own: they are changed there.
    const owned = this.options.poolBrowsers?.(fingerprint)
    if (owned != null)
      throw new NodeDevicesRefusal(
        `${node.name} takes its browsers from the ${owned.pool} pool; change the pool`,
        409,
      )
    const probe = this.browserProbes.get(fingerprint) ?? null
    let sets: ReturnType<typeof browsersInput>
    try {
      sets = browsersInput(
        body,
        defaultSettings(this.engineSettings(fingerprint).browsers),
        supportedSets(probe),
        { name: node.name, probe },
      )
    } catch (error) {
      if (error instanceof BrowsersRefusal)
        throw new NodeDevicesRefusal(error.message)
      throw error
    }
    this.options.master.transaction(() => {
      this.saveEngine(fingerprint, {
        ...this.engineSettings(fingerprint),
        browsers: sets,
      })
      this.options.master.audit(
        actor,
        'testDevices.config',
        `${fingerprint}/browsers`,
      )
    })
    this.schedulePush(fingerprint)
    return this.browsersView(fingerprint)
  }

  /**
   * `POST /api/v2/nodes/:fingerprint/browsers/check`: the node's engine
   * probes its browser again; the view shows `checking` until a report
   * carries the result. A node that is away is a 409, and so is one on an
   * older Mason, with the older-node notice.
   */
  async checkBrowsers(fingerprint: string): Promise<NodeBrowsersView> {
    const node = this.target(fingerprint)
    if (!node.connected)
      throw new NodeDevicesRefusal(
        `${node.name} is not connected, so its browser cannot be checked now`,
        409,
      )
    const older = new NodeDevicesRefusal(
      `This node runs Mason ${node.version ?? '?'}; its browser can be checked after it is upgraded`,
      409,
    )
    const own = fingerprint === this.options.fingerprint
    const link = own ? undefined : this.options.registry.link(fingerprint)
    if (own ? this.local?.browserCheck == null : link == null)
      throw own
        ? older
        : new NodeDevicesRefusal(
            `${node.name} is not connected, so its browser cannot be checked now`,
            409,
          )
    let answer: unknown
    try {
      answer = own
        ? await this.local!.browserCheck!()
        : await link!.request('testDevices.browserCheck', {})
    } catch (error) {
      if (error instanceof LinkError && error.code === 'not_allowed')
        throw older
      throw error
    }
    // The engine's own answer: `checking` while its probe runs, or the
    // state it kept when it started none. The node's next report carries
    // the result (it always sends one after a Re-check).
    const answered = asMaybe(asObject({ probe: asBrowserProbe }))(answer)?.probe
    if (answered != null) this.browserProbes.set(fingerprint, answered)
    return this.browsersView(fingerprint)
  }

  /**
   * The node's capture permission as its view shows it: while its last
   * report lists a physical iPhone, or the permission is not settled
   * (`authorized`, `unsupported`).
   */
  private captureView(fingerprint: string): CapturePermissionView | undefined {
    const capture = this.captures.get(fingerprint)
    if (capture == null) return undefined
    const iphone = (this.reports.get(fingerprint) ?? []).some(
      (device) => device.platform === 'ios' && device.kind === 'device',
    )
    return iphone ||
      (capture.state !== 'authorized' && capture.state !== 'unsupported')
      ? capture
      : undefined
  }

  /** Each shared device's stored `lease_max_seconds`, by device id. */
  private storedLeaseMax(fingerprint: string): Map<string, number | null> {
    return new Map(
      this.rows(fingerprint).map((row) => [row.device, row.lease_max_seconds]),
    )
  }

  /**
   * One device's fields, each checked; `mac` takes only a name and a
   * description. A lease maximum above the cluster's is refused unless it
   * is the one the device's row already holds (seeded, or set before the
   * cluster's maximum was lowered): the push caps it, and a save of the
   * whole node keeps it.
   */
  private checked(
    input: unknown,
    id?: string,
    stored?: Map<string, number | null>,
  ): NodeDeviceInput {
    if (input == null || typeof input !== 'object' || Array.isArray(input))
      throw new NodeDevicesRefusal('Expected a device object')
    const value = input as Record<string, unknown>
    for (const field of Object.keys(value))
      if (
        ![
          'id',
          'name',
          'description',
          'capabilities',
          'shaping',
          'leaseMaxSeconds',
        ].includes(field)
      )
        throw new NodeDevicesRefusal(
          `A device has no field ${field.slice(0, 40)}`,
        )
    const device = deviceId(id ?? value.id)
    if (id != null && value.id != null && value.id !== id)
      throw new NodeDevicesRefusal("The body's id is not the path's")
    const out: NodeDeviceInput = { id: device }
    if (value.name != null) {
      if (
        typeof value.name !== 'string' ||
        value.name.trim() === '' ||
        value.name.length > 64 ||
        CONTROL.test(value.name)
      )
        throw new NodeDevicesRefusal(
          "A device's name is 1–64 characters, without control characters",
        )
      out.name = value.name
    }
    if (value.description != null) {
      if (
        typeof value.description !== 'string' ||
        value.description.length > 500 ||
        /[\u0000-\u0009\u000b-\u001f\u007f]/.test(value.description)
      )
        throw new NodeDevicesRefusal(
          "A device's description is up to 500 characters, without control characters",
        )
      out.description = value.description
    }
    const computer = device === COMPUTER_DEVICE
    if (
      computer &&
      (value.capabilities != null ||
        value.shaping != null ||
        value.leaseMaxSeconds != null)
    )
      throw new NodeDevicesRefusal(
        "The node's own screen (mac) takes only a name and a description",
      )
    if (value.capabilities != null) {
      if (
        typeof value.capabilities !== 'object' ||
        Array.isArray(value.capabilities)
      )
        throw new NodeDevicesRefusal(
          "A device's capabilities are a JSON object",
        )
      if (JSON.stringify(value.capabilities).length > CAPABILITIES_MAX_JSON)
        throw new NodeDevicesRefusal(
          `A device's capabilities are at most ${CAPABILITIES_MAX_JSON / 1024} KB of JSON`,
        )
      out.capabilities = value.capabilities as Record<string, unknown>
    }
    if (value.shaping != null) {
      const known = this.secrets().shaping
      out.shaping = nodeShaping(
        value.shaping,
        (name) => known[name] != null,
        (conditioner) =>
          this.options.conditioners?.paired(conditioner) === true,
      )
    }
    if (value.leaseMaxSeconds != null) {
      const max = this.setting().leaseMaxMinutes * 60
      const seconds = value.leaseMaxSeconds
      if (
        typeof seconds !== 'number' ||
        !Number.isInteger(seconds) ||
        seconds < 60 ||
        (seconds > max && stored?.get(device) !== seconds)
      )
        throw new NodeDevicesRefusal(
          `A device's leaseMaxSeconds is a whole number from 60 to the cluster's maximum, ${max}`,
        )
      out.leaseMaxSeconds = seconds
    }
    return out
  }

  private adbPath(value: unknown): string | undefined {
    if (value == null || value === '') return undefined
    if (
      typeof value !== 'string' ||
      !value.startsWith('/') ||
      value.length > 1024 ||
      CONTROL.test(value) ||
      value.split('/').includes('..')
    )
      throw new NodeDevicesRefusal(
        'adbPath is an absolute path to adb or its directory',
      )
    return value
  }

  /** Whether the node's last report shows a device leased or reserved. */
  private held(fingerprint: string, device: string): boolean {
    const found = this.reports
      .get(fingerprint)
      ?.find((entry) => entry.id === device)
    return found != null && held(found)
  }

  private upsert(fingerprint: string, device: NodeDeviceInput): void {
    const now = this.now()
    this.db
      .prepare(
        `INSERT INTO node_devices(node,device,name,description,capabilities,shaping,lease_max_seconds,unshare_after_lease,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,0,?,?)
         ON CONFLICT(node,device) DO UPDATE SET name=excluded.name,description=excluded.description,
           capabilities=excluded.capabilities,shaping=excluded.shaping,lease_max_seconds=excluded.lease_max_seconds,
           unshare_after_lease=0,updated_at=excluded.updated_at`,
      )
      .run(
        fingerprint,
        device.id,
        device.name ?? null,
        device.description ?? '',
        device.capabilities == null
          ? null
          : JSON.stringify(device.capabilities),
        device.shaping == null ? null : JSON.stringify(device.shaping),
        device.leaseMaxSeconds ?? null,
        now,
        now,
      )
  }

  /** Unshares a device: its row goes, or waits for its lease to end. */
  private unshare(
    fingerprint: string,
    device: string,
    endLeases: boolean,
  ): void {
    if (!endLeases && this.held(fingerprint, device))
      this.db
        .prepare(
          'UPDATE node_devices SET unshare_after_lease=1,updated_at=? WHERE node=? AND device=?',
        )
        .run(this.now(), fingerprint, device)
    else
      this.db
        .prepare('DELETE FROM node_devices WHERE node=? AND device=?')
        .run(fingerprint, device)
  }

  /** `PUT /api/v2/nodes/:fingerprint/devices`: replaces the whole configuration. */
  replace(actor: Actor, fingerprint: string, body: unknown): NodeDevicesView {
    this.target(fingerprint)
    if (body == null || typeof body !== 'object' || Array.isArray(body))
      throw new NodeDevicesRefusal('Expected {devices, engine?}')
    const value = body as Record<string, unknown>
    for (const field of Object.keys(value))
      if (field !== 'devices' && field !== 'engine')
        throw new NodeDevicesRefusal(
          `The configuration has no field ${field.slice(0, 40)}`,
        )
    if (!Array.isArray(value.devices))
      throw new NodeDevicesRefusal('devices lists the shared devices')
    if (value.devices.length > 500)
      throw new NodeDevicesRefusal('A node shares at most 500 devices')
    const stored = this.storedLeaseMax(fingerprint)
    const devices = value.devices.map((entry) =>
      this.checked(entry, undefined, stored),
    )
    const ids = new Set<string>()
    for (const device of devices) {
      if (ids.has(device.id))
        throw new NodeDevicesRefusal(`${device.id} is listed twice`)
      ids.add(device.id)
    }
    let adbPath: string | undefined
    if (value.engine != null) {
      if (typeof value.engine !== 'object' || Array.isArray(value.engine))
        throw new NodeDevicesRefusal('engine is {adbPath?}')
      for (const field of Object.keys(value.engine))
        if (field !== 'adbPath')
          throw new NodeDevicesRefusal(
            `engine has no field ${field.slice(0, 40)}`,
          )
      adbPath = this.adbPath((value.engine as { adbPath?: unknown }).adbPath)
    }
    this.options.master.transaction(() => {
      for (const row of this.rows(fingerprint))
        if (!ids.has(row.device)) this.unshare(fingerprint, row.device, false)
      for (const device of devices) this.upsert(fingerprint, device)
      if (value.engine !== undefined) {
        const rest = { ...this.engineSettings(fingerprint) }
        delete rest.adbPath
        this.saveEngine(fingerprint, {
          ...rest,
          ...(adbPath == null ? {} : { adbPath }),
        })
      }
      this.options.master.audit(actor, 'testDevices.config', fingerprint)
    })
    this.schedulePush(fingerprint)
    return this.view(fingerprint)
  }

  /** `PUT /api/v2/nodes/:fingerprint/devices/:id`: adds or changes one device. */
  put(
    actor: Actor,
    fingerprint: string,
    id: string,
    body: unknown,
  ): NodeDevicesView {
    this.target(fingerprint)
    const device = this.checked(
      body,
      deviceId(id),
      this.storedLeaseMax(fingerprint),
    )
    this.options.master.transaction(() => {
      this.upsert(fingerprint, device)
      this.options.master.audit(
        actor,
        'testDevices.config',
        `${fingerprint}/${device.id}`,
      )
    })
    this.schedulePush(fingerprint)
    return this.view(fingerprint)
  }

  /**
   * `DELETE /api/v2/nodes/:fingerprint/devices/:id[?endLeases=true]`.
   * Without `endLeases` a leased or reserved device keeps its row,
   * waiting for the lease to end; with it the node ends the device's
   * leases first.
   */
  async remove(
    actor: Actor,
    fingerprint: string,
    id: string,
    endLeases: boolean,
  ): Promise<NodeDevicesView> {
    const node = this.target(fingerprint)
    const device = deviceId(id)
    if (!this.rows(fingerprint).some((row) => row.device === device))
      throw new NodeDevicesRefusal(`${device} is not shared on this node`, 404)
    if (endLeases && this.held(fingerprint, device)) {
      if (!node.connected)
        throw new NodeDevicesRefusal(
          `${node.name} is not connected, so its leases cannot be ended now`,
          409,
        )
      const own = fingerprint === this.options.fingerprint
      const params = { devices: [device] }
      if (own) await this.local!.endLeases(params.devices)
      else
        await this.options.registry
          .link(fingerprint)!
          .request('testDevices.endLeases', params)
    }
    this.options.master.transaction(() => {
      this.unshare(fingerprint, device, endLeases)
      this.options.master.audit(
        actor,
        'testDevices.config',
        `${fingerprint}/${device}`,
      )
    })
    this.schedulePush(fingerprint)
    return this.view(fingerprint)
  }

  /** The nodes that may hold leases: the master's own engine, and every paired node, connected or not. */
  holderNodes(): string[] {
    const own = this.options.fingerprint
    return [
      ...(this.local?.endHolderLeases == null ? [] : [own]),
      ...this.options.registry
        .list()
        .filter((node) => node.host !== IN_PROCESS && node.fingerprint !== own)
        .map((node) => node.fingerprint),
    ]
  }

  /** A node's name, for an answer that names it. */
  holderNodeName(fingerprint: string): string {
    return fingerprint === this.options.fingerprint
      ? this.options.own().name
      : (this.options.registry.get(fingerprint)?.name ?? fingerprint)
  }

  /** How a node is asked to end holder sessions' leases; undefined while it is away, or too old. */
  private holderSender(
    fingerprint: string,
  ): ((sub: string, holderIds: string[]) => Promise<unknown>) | undefined {
    if (this.oldNodes.has(fingerprint)) return undefined
    if (fingerprint === this.options.fingerprint) {
      const local = this.local
      if (local?.endHolderLeases == null) return undefined
      return async (sub, holderIds) =>
        await local.endHolderLeases!(sub, holderIds)
    }
    const link = this.options.registry.link(fingerprint)
    if (link == null) return undefined
    return async (sub, holderIds) =>
      await link.request(
        'testDevices.endHolderLeases',
        { sub, holderIds },
        HOLDER_CALL_TIMEOUT_MS,
      )
  }

  /** Whether a node can be asked now. */
  holderReachable(fingerprint: string): boolean {
    return this.holderSender(fingerprint) != null
  }

  /** The sessions a node is ending leases of now. */
  holderBusy(fingerprint: string): string[] {
    return [...(this.holderCalls.get(fingerprint) ?? [])]
  }

  /** Runs `call` once its node has fewer than `HOLDER_CALLS` running, in the order asked. */
  private async holderTurn<T>(
    node: string,
    call: () => Promise<T>,
  ): Promise<T> {
    const turns = this.holderTurns.get(node) ?? { running: 0, waiting: [] }
    this.holderTurns.set(node, turns)
    if (turns.running < HOLDER_CALLS) turns.running++
    else await new Promise<void>((resolve) => turns.waiting.push(resolve))
    try {
      return await call()
    } finally {
      // The next in line takes this call's place.
      const next = turns.waiting.shift()
      if (next == null) turns.running--
      else next()
    }
  }

  /**
   * Asks the nodes, in parallel, to end holder sessions' leases, and waits
   * for them at most `waitMs`. A call still running then, or waiting for
   * its turn, is left to run (`ending`), and `late` hears its end. A node
   * that is away or too old gets no call (`unreached`), nor does one for a
   * session it is busy with.
   */
  async endHolderLeases(
    calls: HolderCall[],
    options: {
      waitMs: number
      signal?: AbortSignal
      late?: (result: HolderCallResult) => void
    },
  ): Promise<HolderCallResult[]> {
    let waiting = true
    const run = async (
      result: HolderCallResult,
      busy: Set<string>,
    ): Promise<void> => {
      const { node, sub, holderIds } = result
      const failed = (sessions: number, why: string): void =>
        this.options.log(
          `testDevices: ${this.holderNodeName(node)} did not end the leases of ${sessions} holder session(s): ${why}`,
        )
      try {
        const { failed: left, ...answer } = asHolderCallAnswer(
          await this.holderTurn(node, async () => {
            // The node can have gone, or come back, while this waited.
            const send = this.holderSender(node)
            if (send == null) throw new Error('it is not connected')
            return await send(sub, holderIds)
          }),
        )
        Object.assign(result, answer, { state: 'ended' })
        if (left.length > 0) failed(answer.owed.length, left.join(', '))
      } catch (error) {
        result.state = 'unreached'
        if (error instanceof LinkError && error.code === 'not_allowed')
          this.oldNodes.add(node)
        failed(holderIds.length, (error as Error)?.message ?? String(error))
      } finally {
        for (const id of holderIds) busy.delete(id)
      }
      if (!waiting) options.late?.(result)
    }
    const running: Array<Promise<void>> = []
    const results = calls.map(({ node, sub, holderIds }): HolderCallResult => {
      const result: HolderCallResult = {
        node,
        sub,
        holderIds,
        state: 'unreached',
        ended: [],
        holders: {},
        owed: holderIds,
      }
      const busy = this.holderCalls.get(node) ?? new Set<string>()
      this.holderCalls.set(node, busy)
      if (this.holderReachable(node) && !holderIds.some((id) => busy.has(id))) {
        for (const id of holderIds) busy.add(id)
        result.state = 'ending'
        running.push(run(result, busy))
      }
      return result
    })
    if (running.length > 0) {
      const done = new AbortController()
      const signals = [done.signal, options.signal].filter((s) => s != null)
      // The delay rejects when the calls are done first, or on `signal`.
      const enough = delay(options.waitMs, undefined, {
        signal: AbortSignal.any(signals),
      }).catch(() => undefined)
      await Promise.race([Promise.all(running), enough])
      done.abort()
    }
    waiting = false
    return results
  }

  /**
   * The workers whose pages a device ticket opens (`mintDeviceTicket`'s
   * rule): connected, with a mesh name and a reported web address, and not
   * the master's in-process co-worker. The Test devices page links a
   * device named `<id>@<meshName>` to its worker by them.
   */
  deviceWorkers(): DeviceWorker[] {
    const out: DeviceWorker[] = []
    for (const node of this.options.registry.list()) {
      if (
        node.role !== 'worker' ||
        !node.connected ||
        node.meshName == null ||
        node.host === IN_PROCESS ||
        this.options.workerWeb?.(node.fingerprint) == null
      )
        continue
      out.push({
        meshName: node.meshName,
        fingerprint: node.fingerprint,
        name: node.name,
      })
    }
    return out.sort((a, b) => a.meshName.localeCompare(b.meshName))
  }

  /**
   * The routes, mounted before `masterApi`: `GET /api/v2/device-workers`
   * needs `testDevices.read`; every configuration route `testDevices.manage`.
   */
  routes(credentials: Credentials): Router {
    const router = Router()
    router.get(
      DEVICE_WORKERS_PATH,
      authenticate(credentials),
      json((_req, res) => {
        allowRole(actorOf(res), 'testDevices.read')
        return this.deviceWorkers()
      }),
    )
    router.use(DEVICE_WORKERS_PATH, apiErrors)
    const base = '/api/v2/nodes/:fingerprint/devices'
    router.use(
      [base, `${base}/:id`],
      express.json({ limit: '1mb' }),
      authenticate(credentials),
    )
    // `master` names the master's own engine, for a page that has not
    // learned the master's fingerprint.
    const node = (req: express.Request): string => {
      const named = String(req.params.fingerprint)
      return named === 'master' ? this.options.fingerprint : named
    }
    const manager = (res: express.Response): Actor => {
      const actor = actorOf(res)
      allowRole(actor, 'testDevices.manage')
      return actor
    }
    const refusals = (
      route: Parameters<typeof json>[0],
    ): express.RequestHandler =>
      json(async (req, res) => {
        try {
          return await route(req, res)
        } catch (error) {
          if (error instanceof NodeDevicesRefusal && error.status === 404)
            throw new NotFound(error.message)
          if (error instanceof NodeDevicesRefusal && error.status === 409)
            throw new Conflict(error.message)
          throw error
        }
      })
    router.get(
      base,
      refusals((req, res) => {
        manager(res)
        return this.view(node(req))
      }),
    )
    router.put(
      base,
      refusals((req, res) => this.replace(manager(res), node(req), req.body)),
    )
    router.put(
      `${base}/:id`,
      refusals((req, res) =>
        this.put(manager(res), node(req), String(req.params.id), req.body),
      ),
    )
    router.delete(
      `${base}/:id`,
      refusals(
        async (req, res) =>
          await this.remove(
            manager(res),
            node(req),
            String(req.params.id),
            req.query.endLeases === 'true',
          ),
      ),
    )
    router.use([base, `${base}/:id`], apiErrors)
    const browsers = '/api/v2/nodes/:fingerprint/browsers'
    router.use(
      [browsers, `${browsers}/check`],
      express.json({ limit: '64kb' }),
      authenticate(credentials),
    )
    router.get(
      browsers,
      refusals((req, res) => {
        manager(res)
        return this.browsersView(node(req))
      }),
    )
    router.put(
      browsers,
      refusals((req, res) =>
        this.setBrowsers(manager(res), node(req), req.body),
      ),
    )
    router.post(
      `${browsers}/check`,
      refusals(async (req, res) => {
        manager(res)
        return await this.checkBrowsers(node(req))
      }),
    )
    router.use([browsers, `${browsers}/check`], apiErrors)
    return router
  }
}

/** A device the engine lists with a lease or a reservation that has not started. */
function held(device: DiscoveredDevice): boolean {
  return device.lease != null || (device.reservations?.length ?? 0) > 0
}

/** One reported device, or undefined for an entry that does not read as one. */
const asUnknownDevice = (raw: unknown): DiscoveredDevice | undefined =>
  asMaybe(asDiscoveredDevice)(raw)
