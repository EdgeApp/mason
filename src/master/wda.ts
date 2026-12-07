import { createHash, randomUUID } from 'node:crypto'
import express, { Router } from 'express'
import { asMaybe } from 'cleaners'
import { LinkError, type Link } from '../link/link.js'
import { AppleApiError } from '../apple/connect.js'
import type { CertificateView } from '../apple/certificates.js'
import type { AppleService } from '../apple/service.js'
import {
  asWdaBuildAnswer,
  asWdaBuilt,
  type DiscoveredDevice,
  type WdaBuildRequest,
  type WdaStatus,
} from '../shared/api/testDevices.js'
import {
  actorOf,
  apiErrors,
  authenticate,
  json,
  NotFound,
  type Credentials,
} from './api.js'
import type { MasterDatabase } from './database.js'
import { allowRole } from './permissions.js'

/** A build with no `testDevices.wdaBuilt` within this long has failed. */
export const WDA_BUILD_TIMEOUT_MS = 30 * 60 * 1000
/** How often the team's certificate and profile are checked again. */
export const WDA_RENEW_MS = 6 * 60 * 60 * 1000

/** The WebDriverAgent bundle id: the team's id, lowercased, then `.mason.wda`. */
export function wdaBundleId(team: string): string {
  return `${team.toLowerCase()}.mason.wda`
}

const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex')

/** Apple refused the development certificate: the message says whose it holds. */
class CertificateConflict extends Error {}

/** What the master knows of one node's WebDriverAgent. */
interface NodeWda {
  /** The team, bundle id and shared iPhones the last check was for. */
  shape: string
  /** The team, bundle id, certificate, profile and iOS versions the last build was for. */
  key?: string
  buildId?: string
  status: WdaStatus
  timer?: NodeJS.Timeout
  /** A check that found a new build due while this one ran on the node: run at its end. */
  after?: { renew?: boolean; force?: boolean }
}

/**
 * WebDriverAgent signed with the master's Apple team. For each node that
 * shares a physical iPhone or iPad, the master (through `AppleService`,
 * no Apple command-line call) registers the device's UDID with the chosen
 * team, keeps a development certificate with its key and a development
 * profile for `<team>.mason.wda.xctrunner` covering the team's devices,
 * then asks the node to build WebDriverAgent with them
 * (`testDevices.wdaBuild`, answered at once) and follows the build to its
 * `testDevices.wdaBuilt` event. It checks again every six hours and when
 * the shared iPhones change; a new profile is a new build. Each check asks
 * Apple whether the certificate and the profile are still there (revoked
 * or deleted by hand, or by another master), and makes new ones when not.
 */
export class WdaSigning {
  private readonly nodes = new Map<string, NodeWda>()
  private readonly checking = new Map<string, Promise<void>>()
  /**
   * A check asked while one runs: run again after it, as a renewal when
   * any ask was one, and forced when a forced ask came after the last
   * build sent (`forceAt` is `sent` at that ask).
   */
  private readonly again = new Map<
    string,
    { renew: boolean; forceAt?: number }
  >()
  /** How many builds each node was sent: a forced ask is met by a later one. */
  private readonly sent = new Map<string, number>()
  private readonly registered = new Set<string>()
  private renewal: NodeJS.Timeout | undefined
  private stopped = false

  constructor(
    private readonly options: {
      master: MasterDatabase
      apple: Pick<
        AppleService,
        | 'certificates'
        | 'profiles'
        | 'teams'
        | 'connect'
        | 'wdaCertificate'
        | 'wdaCertificateTeams'
      >
      provisioning: {
        registerDevice(
          team: string,
          device: { udid: string; product: string; name: string | null },
        ): Promise<boolean>
      }
      /** The `testDevices` area's team choice. */
      setting: () => { appleTeam?: string }
      /** The physical iPhones and iPads a node shares, as it last reported them. */
      iphones: (fingerprint: string) => DiscoveredDevice[]
      /** The master's own fingerprint, whose engine builds in process. */
      fingerprint: string
      link: (fingerprint: string) => Link | undefined
      /** The master's own engine's build, when it runs one. */
      local: () => ((request: WdaBuildRequest) => Promise<unknown>) | undefined
      /** Whether a node runs macOS; undefined when the master does not know (it asks, and the node says). */
      macOS: (fingerprint: string) => boolean | undefined
      /** A node's name and Mason version, for the status sentences. */
      node: (fingerprint: string) => { name: string; version?: string }
      log: (line: string) => void
      buildTimeoutMs?: number
      renewMs?: number
    },
  ) {}

  start(): void {
    this.renewal = setInterval(() => {
      this.renew()
    }, this.options.renewMs ?? WDA_RENEW_MS)
    this.renewal.unref()
  }

  stop(): void {
    this.stopped = true
    clearInterval(this.renewal)
    for (const state of this.nodes.values()) clearTimeout(state.timer)
  }

  /** The team test devices use: the setting's, else the only one; undefined with several and no choice. */
  team(): string | undefined {
    const teams = this.options.apple.teams()
    const chosen = this.options.setting().appleTeam
    if (chosen != null && teams.includes(chosen)) return chosen
    return teams.length === 1 ? teams[0] : undefined
  }

  /** `engine.wda` in a node's push: only for a node that shares an iPhone, once a team is chosen. */
  pushed(
    fingerprint: string,
  ): { teamId: string; bundleId: string } | undefined {
    const team = this.team()
    if (team == null || this.options.iphones(fingerprint).length === 0)
      return undefined
    return {
      teamId: team,
      bundleId: wdaBundleId(team),
    }
  }

  /** `NodeDevicesView.wda`: absent for a node that shares no iPhone. */
  status(fingerprint: string): WdaStatus | undefined {
    if (this.options.iphones(fingerprint).length === 0) return undefined
    const team = this.team()
    if (team == null)
      return {
        builds: [],
        state: 'needsTeam',
        error:
          this.options.apple.teams().length === 0
            ? 'Add an Apple team with an App Store Connect key in Settings → Apple'
            : 'Choose a team for test devices',
      }
    // No check has run since the master started (the node is offline,
    // or has not been pushed yet): nothing is building.
    const state = this.nodes.get(fingerprint)?.status
    return state ?? { team, builds: [], state: 'pending' }
  }

  /** Forgets a removed node. */
  forget(fingerprint: string): void {
    clearTimeout(this.nodes.get(fingerprint)?.timer)
    this.nodes.delete(fingerprint)
  }

  /** A node's link dropped: a build it was running did not finish. */
  linkDown(fingerprint: string): void {
    const state = this.nodes.get(fingerprint)
    if (state?.status.state !== 'building' || state.buildId == null) return
    this.unfinished(fingerprint, state)
  }

  /**
   * The Apple teams' keys or certificates changed (an own key, an imported
   * certificate, the apple area): a refused-certificate notice of a team
   * WebDriverAgent no longer signs with goes, and each node whose signing
   * failed is checked again. A notice of the team that those checks left
   * (no node was left to check, or none reached the certificate) is
   * checked with Apple itself.
   */
  appleChanged(): void {
    if (this.stopped) return
    const team = this.team()
    for (const other of this.options.apple.wdaCertificateTeams())
      if (other !== team) this.options.apple.wdaCertificate(other, undefined)
    const checks = [...this.nodes]
      .filter(([, state]) => state.status.state === 'failed')
      .map(async ([fingerprint]) => {
        await this.check(fingerprint)
      })
    if (team == null) return
    void Promise.all(checks).then(async () => {
      if (
        !this.stopped &&
        this.team() === team &&
        this.options.apple.wdaCertificateTeams().includes(team)
      )
        await this.recheckCertificate(team)
    })
  }

  /**
   * Whether the team's development certificate still conflicts, asked of
   * Apple: its notice goes once this master holds a current one (its .p12
   * imported), or the team's API key holds none (a key of this master's
   * own, or the certificate revoked). An Apple error keeps it.
   */
  private async recheckCertificate(team: string): Promise<void> {
    const apple = this.options.apple
    try {
      await apple.certificates.sync(team)
      let resolved = apple.certificates.current(team, 'development') != null
      if (!resolved) {
        const keyId = apple.connect(team)?.key.keyId
        resolved =
          keyId != null &&
          (await apple.certificates.developmentHolder(team, keyId)) == null
      }
      if (resolved && !this.stopped && this.team() === team)
        apple.wdaCertificate(team, undefined)
    } catch (error) {
      this.options.log(
        `WebDriverAgent: the development certificate of team ${team} could not be checked again: ${(error as Error)?.message ?? String(error)}`,
      )
    }
  }

  /** Checks every node with WebDriverAgent again: a new profile means a new build. */
  renew(): void {
    for (const fingerprint of [...this.nodes.keys()])
      void this.check(fingerprint, { renew: true })
  }

  /**
   * Brings a node's WebDriverAgent up to date, one check at a time per
   * node: after each push, on renewal and on "Build again". A node whose
   * team and shared iPhones are those of a build that is running or ready
   * is left alone, unless renewal or `force` asks; a failed one is tried
   * again. Any ask that comes while another check runs (a push's too) runs
   * once after it: a renewal when one of them was, and forced only when a
   * forced ask came after the last build sent, which met it otherwise.
   */
  async check(
    fingerprint: string,
    how: { renew?: boolean; force?: boolean } = {},
  ): Promise<void> {
    const running = this.checking.get(fingerprint)
    if (running != null) {
      const queued = this.again.get(fingerprint)
      const forceAt =
        how.force === true ? this.sentTo(fingerprint) : queued?.forceAt
      this.again.set(fingerprint, {
        renew: how.renew === true || queued?.renew === true,
        ...(forceAt == null ? {} : { forceAt }),
      })
      return await running
    }
    const run = (async (): Promise<void> => {
      let next = how
      for (;;) {
        await this.checkNow(fingerprint, next).catch((error: unknown) => {
          const message = (error as Error)?.message ?? String(error)
          this.options.log(
            `WebDriverAgent signing for ${this.options.node(fingerprint).name} failed: ${message}`,
          )
          // "Build again" marked the node building before this check, and
          // only a build sent ends that: say why none was.
          const state = this.nodes.get(fingerprint)
          if (state?.status.state === 'building' && state.buildId == null)
            this.fail(
              fingerprint,
              state.shape,
              state.status.team,
              `Signing WebDriverAgent failed: ${message}`,
            )
        })
        const queued = this.again.get(fingerprint)
        if (queued == null) break
        this.again.delete(fingerprint)
        next = {
          ...(queued.renew ? { renew: true } : {}),
          ...(queued.forceAt === this.sentTo(fingerprint)
            ? { force: true }
            : {}),
        }
      }
    })()
    this.checking.set(fingerprint, run)
    try {
      await run
    } finally {
      this.checking.delete(fingerprint)
    }
  }

  /**
   * Marks the WebDriverAgent profile deleted when Apple no longer has it
   * (or holds it as invalid), so `ensure` makes a new one.
   */
  private async forgetDeletedProfile(
    team: string,
    bundleId: string,
  ): Promise<void> {
    const db = this.options.master.db
    const row = db
      .prepare(
        "SELECT id,apple_id,name FROM apple_profiles WHERE team_id=? AND bundle_id=? AND distribution='development' AND platform='ios' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1",
      )
      .get(team, bundleId) as
      | { id: number; apple_id: string | null; name: string }
      | undefined
    const connect = this.options.apple.connect(team)
    if (row?.apple_id == null || connect == null) return
    let gone: boolean
    try {
      const found = await connect.request<{
        data?: { attributes?: { profileState?: string } }
      }>('GET', `/v1/profiles/${encodeURIComponent(row.apple_id)}`)
      gone = found?.data?.attributes?.profileState === 'INVALID'
    } catch (error) {
      if (!(error instanceof AppleApiError && error.status === 404)) throw error
      gone = true
    }
    if (!gone) return
    db.prepare('UPDATE apple_profiles SET deleted_at=? WHERE id=?').run(
      this.options.master.now(),
      row.id,
    )
    this.options.log(
      `WebDriverAgent: the profile ${row.name} is no longer valid at Apple; making a new one`,
    )
  }

  private sentTo(fingerprint: string): number {
    return this.sent.get(fingerprint) ?? 0
  }

  private set(fingerprint: string, state: NodeWda): void {
    const previous = this.nodes.get(fingerprint)
    if (previous != null && previous.timer !== state.timer)
      clearTimeout(previous.timer)
    this.nodes.set(fingerprint, state)
  }

  private fail(
    fingerprint: string,
    shape: string,
    team: string | undefined,
    error: string,
  ): void {
    this.set(fingerprint, {
      shape,
      status: {
        ...(team == null ? {} : { team }),
        builds: [],
        state: 'failed',
        error: error.slice(0, 4000),
      },
    })
  }

  /**
   * Makes the team's development certificate. Apple answers 409 while the
   * team's API key already has a current one this master does not hold:
   * that certificate is named, with what to do, in the status and a notice.
   */
  private async createDevelopment(
    team: string,
    fingerprint: string,
  ): Promise<CertificateView> {
    const apple = this.options.apple
    try {
      return await apple.certificates.create(team, 'development')
    } catch (error) {
      if (!(error instanceof AppleApiError && error.status === 409)) throw error
      const keyId = apple.connect(team)?.key.keyId
      const holder =
        keyId == null
          ? undefined
          : await apple.certificates
              .developmentHolder(team, keyId)
              .catch(() => undefined)
      const instructions = `Import its .p12 into this master (Settings → Apple → Certificates, or POST /api/v2/apple/certificates), or revoke it at Apple if nothing uses it. Another Mason master that shares this team key may hold it.`
      const message =
        holder == null
          ? `App Store Connect allows one current development certificate per API key, and team ${team}'s key${keyId == null ? '' : ` ${keyId}`} already has one. ${instructions} Apple said: ${error.message}`
          : `App Store Connect allows one current development certificate per API key, and team ${team}'s key ${keyId} already has one: ${holder.name} (${holder.id}), expires ${new Date(holder.expiresAt).toISOString().slice(0, 10)}. ${instructions}`
      apple.wdaCertificate(team, message)
      this.options.log(
        `WebDriverAgent: ${this.options.node(fingerprint).name}: ${message}`,
      )
      throw new CertificateConflict(message)
    }
  }

  private async checkNow(
    fingerprint: string,
    how: { renew?: boolean; force?: boolean },
  ): Promise<void> {
    if (this.stopped) return
    const name = this.options.node(fingerprint).name
    const iphones = this.options.iphones(fingerprint)
    if (iphones.length === 0) {
      this.forget(fingerprint)
      return
    }
    const team = this.team()
    if (team == null) {
      // The status says so; nothing is built until a team is chosen.
      this.forget(fingerprint)
      return
    }
    const bundleId = wdaBundleId(team)
    const shape = JSON.stringify([
      team,
      bundleId,
      iphones.map((device) => [device.id, device.osVersion ?? '']),
    ])
    const current = this.nodes.get(fingerprint)
    if (
      how.renew !== true &&
      how.force !== true &&
      current?.shape === shape &&
      (current.status.state === 'ready' || current.status.state === 'building')
    )
      return
    if (this.options.macOS(fingerprint) === false) {
      this.fail(
        fingerprint,
        shape,
        team,
        `WebDriverAgent builds on macOS only, and ${name} is not a Mac`,
      )
      return
    }
    const apple = this.options.apple
    let profile: Awaited<ReturnType<typeof apple.profiles.ensure>>
    let certificate: NonNullable<ReturnType<typeof apple.certificates.current>>
    try {
      for (const device of iphones) {
        const key = `${team}/${device.id}`
        if (this.registered.has(key)) continue
        const added = await this.options.provisioning.registerDevice(team, {
          udid: device.id,
          product: device.model ?? 'iPhone',
          name: device.name ?? null,
        })
        this.registered.add(key)
        this.options.log(
          added
            ? `WebDriverAgent: registered ${device.id} with team ${team}`
            : `WebDriverAgent: ${device.id} is already registered with team ${team}; skipped`,
        )
      }
      // The local rows say only what this master made: Apple may have
      // revoked the certificate or deleted the profile since.
      await apple.certificates.sync(team)
      await this.forgetDeletedProfile(team, `${bundleId}.xctrunner`)
      const existing = apple.certificates.current(team, 'development')
      certificate =
        existing ?? (await this.createDevelopment(team, fingerprint))
      apple.wdaCertificate(team, undefined)
      this.options.log(
        existing == null
          ? `WebDriverAgent: created the development certificate ${certificate.name} (${certificate.serial}) for team ${team}`
          : `WebDriverAgent: using the development certificate ${certificate.name} (${certificate.serial}) of team ${team}`,
      )
      await apple.profiles.devices(team, 'ios', true)
      profile = await apple.profiles.ensure({
        team,
        bundleId: `${bundleId}.xctrunner`,
        distribution: 'development',
        platform: 'ios',
      })
      this.options.log(
        `WebDriverAgent: the profile ${profile.name} (${profile.uuid}) signs ${bundleId}.xctrunner`,
      )
    } catch (error) {
      const message =
        error instanceof CertificateConflict
          ? error.message
          : `Signing WebDriverAgent with team ${team} failed: ${(error as Error)?.message ?? String(error)}`
      const running = this.nodes.get(fingerprint)
      if (running?.status.state === 'building' && running.buildId != null) {
        // A renewal or "Build again" while the node builds: the build
        // runs on, followed to its end; Apple is asked again after it.
        this.options.log(`WebDriverAgent: ${name}: ${message}`)
        running.after = {
          ...running.after,
          ...(how.renew === true ? { renew: true } : {}),
          ...(how.force === true ? { force: true } : {}),
        }
        return
      }
      this.fail(fingerprint, shape, team, message)
      return
    }
    const profileDigest = sha256(profile.content)
    const versions = [
      ...new Set(iphones.map((device) => device.osVersion ?? '')),
    ].sort()
    const key = JSON.stringify([
      team,
      bundleId,
      certificate.sha1,
      profileDigest,
      versions,
    ])
    const profileExpires = (
      this.options.master.db
        .prepare(
          'SELECT expires_at FROM apple_profiles WHERE team_id=? AND uuid=? ORDER BY id DESC LIMIT 1',
        )
        .get(team, profile.uuid) as { expires_at: number } | undefined
    )?.expires_at
    const latest = this.nodes.get(fingerprint)
    if (
      how.force !== true &&
      latest?.key === key &&
      (latest.status.state === 'ready' || latest.status.state === 'building')
    ) {
      // Nothing changed at Apple: only the shape (a renamed device) moves on.
      if (latest.shape !== shape)
        this.nodes.set(fingerprint, { ...latest, shape })
      return
    }
    if (latest?.status.state === 'building' && latest.buildId != null) {
      // The node runs one build at a time, and would refuse this one:
      // check again when the running build ends.
      latest.after = {
        ...(how.renew === true || latest.after?.renew === true
          ? { renew: true }
          : {}),
        ...(how.force === true || latest.after?.force === true
          ? { force: true }
          : {}),
      }
      return
    }
    const identity = apple.certificates.identity(certificate.id)
    const buildId = randomUUID()
    const request: WdaBuildRequest = {
      buildId,
      teamId: team,
      bundleId,
      certificate: identity.certificate,
      privateKey: identity.privateKey,
      sha1: identity.sha1,
      profile,
      profileDigest,
    }
    const building: NodeWda = {
      shape,
      key,
      buildId,
      status: {
        team,
        ...(profileExpires == null ? {} : { profileExpires }),
        builds: [],
        state: 'building',
      },
    }
    this.set(fingerprint, building)
    this.sent.set(fingerprint, this.sentTo(fingerprint) + 1)
    let answer: ReturnType<typeof asWdaBuildAnswer>
    try {
      const own = fingerprint === this.options.fingerprint
      const local = own ? this.options.local() : undefined
      const link = own ? undefined : this.options.link(fingerprint)
      if (own && local == null)
        throw new Error('The master runs no engine to build WebDriverAgent')
      if (!own && link == null) throw new Error(`${name} is not connected`)
      answer = asWdaBuildAnswer(
        own
          ? await local!(request)
          : await link!.request('testDevices.wdaBuild', request),
      )
    } catch (error) {
      if (this.nodes.get(fingerprint) !== building) return
      const message =
        error instanceof LinkError && error.code === 'not_allowed'
          ? `This node runs Mason ${this.options.node(fingerprint).version ?? '?'}; WebDriverAgent builds after it is upgraded`
          : `The build on ${name} did not start: ${(error as Error)?.message ?? String(error)}`
      this.fail(fingerprint, shape, team, message)
      return
    }
    if (this.nodes.get(fingerprint) !== building) return
    if (!answer.started && answer.running != null) {
      // The node still runs a build this master lost track of (its link
      // dropped, or the master restarted): follow that build to its end,
      // and check again after it unless it was this very build. This one
      // was not sent, so a forced ask queued during it is not met.
      this.sent.set(fingerprint, this.sentTo(fingerprint) - 1)
      const known = latest?.buildId === answer.running ? latest.key : undefined
      const adopted: NodeWda = {
        shape,
        ...(known == null ? {} : { key: known }),
        buildId: answer.running,
        status: building.status,
      }
      if (known !== key || how.force === true)
        adopted.after = how.force === true ? { force: true } : { renew: true }
      this.set(fingerprint, adopted)
      this.options.log(
        `WebDriverAgent: ${name} is still building ${answer.running}; following it`,
      )
      this.follow(fingerprint, adopted)
      return
    }
    if (!answer.started) {
      this.fail(
        fingerprint,
        shape,
        team,
        answer.error ?? `The build on ${name} did not start`,
      )
      return
    }
    this.options.log(`WebDriverAgent: ${name} is building ${buildId}`)
    this.follow(fingerprint, building)
  }

  /** Fails a build that sends no `testDevices.wdaBuilt` within the timeout. */
  private follow(fingerprint: string, building: NodeWda): void {
    const timer = setTimeout(() => {
      const state = this.nodes.get(fingerprint)
      if (
        state != null &&
        state.buildId === building.buildId &&
        state.status.state === 'building'
      )
        this.unfinished(fingerprint, state)
    }, this.options.buildTimeoutMs ?? WDA_BUILD_TIMEOUT_MS)
    timer.unref()
    building.timer = timer
  }

  private unfinished(fingerprint: string, state: NodeWda): void {
    clearTimeout(state.timer)
    this.set(fingerprint, {
      shape: state.shape,
      ...(state.key == null ? {} : { key: state.key }),
      ...(state.buildId == null ? {} : { buildId: state.buildId }),
      status: {
        ...state.status,
        state: 'failed',
        error: `The build on ${this.options.node(fingerprint).name} did not finish`,
      },
    })
  }

  /** `testDevices.wdaBuilt`: the build's end; one for another build is ignored. */
  built(fingerprint: string, params: unknown): void {
    const event = asMaybe(asWdaBuilt)(params)
    if (event == null) return
    const state = this.nodes.get(fingerprint)
    if (
      state == null ||
      state.buildId !== event.buildId ||
      state.status.state !== 'building'
    )
      return
    clearTimeout(state.timer)
    const name = this.options.node(fingerprint).name
    // The Xcode this build used; a build that found none names none.
    const previous = { ...state.status }
    delete previous.xcode
    const xcode = event.xcode == null ? {} : { xcode: event.xcode }
    if (event.error != null || event.builds == null) {
      this.options.log(`WebDriverAgent: the build on ${name} failed`)
      this.set(fingerprint, {
        shape: state.shape,
        ...(state.key == null ? {} : { key: state.key }),
        buildId: event.buildId,
        status: {
          ...previous,
          ...xcode,
          state: 'failed',
          error: (event.error ?? 'The build sent no builds').slice(0, 4000),
        },
      })
    } else {
      this.options.log(
        `WebDriverAgent: ${name} built ${event.builds.map((build) => `iOS ${build.osVersion}`).join(', ')}`,
      )
      this.set(fingerprint, {
        shape: state.shape,
        ...(state.key == null ? {} : { key: state.key }),
        buildId: event.buildId,
        status: {
          ...previous,
          ...xcode,
          builds: event.builds,
          state: 'ready',
        },
      })
    }
    // A check that found a new build due while this one ran.
    if (state.after != null) void this.check(fingerprint, state.after)
  }

  /** The master's link method from nodes: their builds' ends. */
  methods(): {
    events: Record<string, (params: unknown, link: Link) => void>
  } {
    return {
      events: {
        'testDevices.wdaBuilt': (params, link): void => {
          const fingerprint = link.peer?.fingerprint
          if (fingerprint == null || this.options.link(fingerprint) !== link)
            return
          this.built(fingerprint, params)
        },
      },
    }
  }

  /**
   * "Build again": the node's status is building at once, and a check
   * that builds whatever the profile follows (after one that is running).
   * While the node is building already (a stale page, or a second press)
   * it does nothing: that build's end stands.
   */
  buildAgain(fingerprint: string): void {
    const current = this.nodes.get(fingerprint)
    if (current?.status.state === 'building') return
    const team = this.team()
    if (team != null) {
      clearTimeout(current?.timer)
      const status: WdaStatus = {
        ...(current?.status ?? { builds: [] }),
        team,
        state: 'building',
      }
      delete status.error
      this.nodes.set(fingerprint, {
        shape: current?.shape ?? '',
        ...(current?.key == null ? {} : { key: current.key }),
        status,
      })
    }
    void this.check(fingerprint, { force: true })
  }

  /**
   * `POST /api/v2/nodes/:fingerprint/wda/build` ("Build again"), with
   * `testDevices.manage`; `master` names the master's own engine, as the
   * devices routes take it.
   */
  routes(credentials: Credentials): Router {
    const router = Router()
    const route = '/api/v2/nodes/:fingerprint/wda/build'
    router.use(
      route,
      express.json({ limit: '16kb' }),
      authenticate(credentials),
    )
    router.post(
      route,
      json((req, res) => {
        allowRole(actorOf(res), 'testDevices.manage')
        const named = String(req.params.fingerprint)
        const fingerprint =
          named === 'master' ? this.options.fingerprint : named
        if (this.options.iphones(fingerprint).length === 0)
          throw new NotFound('That node shares no iPhone')
        this.buildAgain(fingerprint)
        return { started: true }
      }),
    )
    router.use(route, apiErrors)
    return router
  }
}
