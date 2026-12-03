import { AppleApiError } from '../apple/connect.js'
import {
  applePlatforms,
  deviceClasses,
  deviceClassOf,
  type ApplePlatform,
} from '../apple/profiles.js'
import type { AppleService } from '../apple/service.js'
import { TEAM_REFUSED_NOTE } from '../shared/catalog.js'
import type { MasterDatabase } from './database.js'
import type { Jobs, JobView } from './jobs.js'
import type { Project, Projects } from './projects.js'
import { isGlob, ruleFor } from './rules.js'

/** Attempts at Apple for a device before it shows an error the tester can retry. */
const ATTEMPTS = 3
/** At most this many branches of a project are built for a new device. */
export const MAX_DEVICE_BRANCHES = 20
/** A device's error when no connected team signs an app for it. */
const NO_TEAM_NOTE = 'No Apple team with an App Store Connect key signs an app'

/** Why Apple did not take a device, as its note says. */
const refusal = (error: unknown): string =>
  error instanceof AppleApiError && error.status === 409
    ? `Apple refused the device: ${error.message}`
    : (error as Error).message

/** A refusal is final; anything else (a 429, a 5xx, the network) is tried again. */
const isFinal = (error: unknown): boolean =>
  error instanceof AppleApiError && error.status < 500 && error.status !== 429

/** A device's note without the sentence naming one team as refusing it. */
export function withoutRefusal(message: string, label: string): string {
  const [before = '', ...notes] = message.split(TEAM_REFUSED_NOTE)
  return [
    before.trim(),
    ...notes
      .filter((note) => !note.startsWith(`${label},`))
      .map((note) => `${TEAM_REFUSED_NOTE}${note.trim()}`),
  ]
    .filter((part) => part !== '')
    .join(' ')
}

/**
 * Devices and "Prepare for this device" requests the host sent through its
 * outbox, handled on the master with its App Store Connect client: each new
 * device is registered with Apple in every connected team that signs an app
 * for its device class (an iPhone: an iOS app), each team on its own, so a
 * team that refuses it is named in the device's note and the others keep
 * it; the development and ad hoc profiles Mason holds for the teams that
 * took it are made again with the full list of enabled devices (the
 * replacement before the old profile is deleted), and builds of the
 * automatic branches of each project with an app for the device's class,
 * whose build runs when a device is registered, are queued so they can
 * install on it. A prepare request becomes a job pinned to the build's
 * branch and commit. No Apple credential leaves the master.
 */
export class Provisioning {
  private running: Promise<void> | undefined
  private again = false
  /** Teams just connected or set up, whose registered devices go to them next pass. */
  private readonly joining = new Set<string>()
  /** Passes a team's joining has failed at Apple for a reason worth trying again. */
  private readonly joinAttempts = new Map<string, number>()
  private timer: NodeJS.Timeout | undefined

  constructor(
    private readonly options: {
      master: MasterDatabase
      apple: AppleService
      projects: Projects
      jobs: Jobs
      /** Workflows that run when a device is registered, and placing new jobs. */
      scheduler: { deviceRegistered(): JobView[]; poke(): void }
      log?: (line: string) => void
    },
  ) {}
  private get db(): MasterDatabase['db'] {
    return this.options.master.db
  }

  start(intervalMs = 10 * 60 * 1000): void {
    this.poke()
    this.timer = setInterval(() => {
      this.poke()
    }, intervalMs)
    this.timer.unref()
  }
  stop(): void {
    clearInterval(this.timer)
  }

  /** Handles what is waiting; one pass at a time, and once more when asked during a pass. */
  poke(): Promise<void> {
    if (this.running != null) {
      this.again = true
      return this.running
    }
    this.running = (async (): Promise<void> => {
      do {
        this.again = false
        // One step failing leaves the others to run.
        for (const step of [
          async (): Promise<void> => await this.devices(),
          async (): Promise<void> => await this.joins(),
          async (): Promise<void> => this.prepares(),
        ])
          await step().catch((error: unknown) => {
            this.options.log?.(
              `Device provisioning failed: ${(error as Error).message}`,
            )
          })
      } while (this.again)
    })().finally(() => {
      this.running = undefined
    })
    return this.running
  }

  /** Projects with an app for a device class, and the Apple teams that sign those apps. */
  private projectsFor(
    deviceClass: string | undefined,
  ): Array<{ project: Project; teams: string[] }> {
    const fits = (app: Project['apps'][number]): boolean =>
      app.platforms.some(
        (platform) =>
          platform in deviceClasses &&
          deviceClasses[platform as ApplePlatform].includes(deviceClass ?? ''),
      )
    return this.options.projects
      .list()
      .filter((project) => project.enabled && project.apps.some(fits))
      .map((project) => ({
        project,
        teams: project.apps
          .filter((app) => fits(app) && app.apple != null)
          .map((app) => app.apple!.team),
      }))
  }

  private setStatus(id: number, status: string, message = ''): void {
    this.db
      .prepare('UPDATE devices SET status=?,message=?,updated_at=? WHERE id=?')
      .run(status, message, this.options.master.now(), id)
    this.options.master.change('device', id)
  }

  private async devices(): Promise<void> {
    const pending = this.db
      .prepare(
        "SELECT d.id,d.udid,d.product,(SELECT name FROM account_devices WHERE device_id=d.id ORDER BY created_at LIMIT 1) name FROM devices d WHERE d.status IN ('pending','processing') ORDER BY d.id",
      )
      .all() as Array<{
      id: number
      udid: string
      product: string
      name: string | null
    }>
    if (pending.length === 0) return
    const signing = (entries: Array<{ teams: string[] }>): string[] =>
      [...new Set(entries.flatMap((entry) => entry.teams))].filter(
        (team) => this.options.apple.connect(team) != null,
      )
    const registered: Array<{
      id: number
      teams: string[]
      /** Some team took it for the first time. */
      fresh: boolean
      projects: Project[]
      message: string
    }> = []
    const label = (team: string): string => this.options.apple.teamLabel(team)
    // Each team a device went to, with the platforms whose profiles carry it.
    const changed = new Map<string, Set<ApplePlatform>>()
    for (const device of pending) {
      const deviceClass = deviceClassOf(device.product)
      const projects = this.projectsFor(deviceClass)
      const teams = signing(projects)
      if (teams.length === 0) {
        this.setStatus(
          device.id,
          'error',
          `${NO_TEAM_NOTE} for this device (${device.product}) on this master`,
        )
        continue
      }
      this.setStatus(device.id, 'processing')
      // Each team on its own: one that refuses the device leaves the others
      // registered, and the device's note names it.
      const joined: string[] = []
      const failed: Array<{ team: string; error: unknown }> = []
      for (const team of teams)
        try {
          await this.registerDevice(team, device)
          joined.push(team)
        } catch (error) {
          failed.push({ team, error })
        }
      const describe = ({ team, error }: (typeof failed)[number]): string =>
        teams.length > 1 ? `${label(team)}: ${refusal(error)}` : refusal(error)
      if (failed.length > 0) {
        const attempts = this.attempt(device.id)
        const message = failed.map(describe).join(' ').slice(0, 500)
        if (
          !failed.every(({ error }) => isFinal(error)) &&
          attempts < ATTEMPTS
        ) {
          this.setStatus(device.id, 'pending', message)
          continue
        }
        if (joined.length === 0) {
          this.setStatus(device.id, 'error', message)
          continue
        }
      }
      // Only the teams whose builds were never queued for it: a Retry that a
      // team still refuses builds nothing again for the teams that took it.
      const built = this.built(device.id)
      const fresh = joined.filter((team) => !built.includes(team))
      registered.push({
        id: device.id,
        teams: joined,
        fresh: fresh.length > 0,
        projects: projects
          .filter((entry) => entry.teams.some((team) => fresh.includes(team)))
          .map((entry) => entry.project),
        message: failed
          .map(
            ({ team, error }) =>
              `${TEAM_REFUSED_NOTE}${label(team)}, so its apps cannot install on this device: ${refusal(error)}`,
          )
          .join(' ')
          .slice(0, 500),
      })
      for (const team of joined) {
        const platforms = changed.get(team) ?? new Set<ApplePlatform>()
        for (const platform of applePlatforms)
          if (deviceClasses[platform].includes(deviceClass ?? ''))
            platforms.add(platform)
        changed.set(team, platforms)
      }
      this.db
        .prepare('DELETE FROM apple_cache WHERE key=?')
        .run(`attempts:${device.id}`)
    }
    if (registered.length === 0) return
    await this.remake(changed)
    for (const { id, message } of registered)
      this.setStatus(id, 'registered', message)
    // Builds, and the workflows that run when a device is registered, only
    // for a device some team took for the first time.
    if (registered.some((entry) => entry.fresh))
      this.queueBuilds([
        ...new Set(registered.flatMap((entry) => entry.projects)),
      ])
    for (const { id, teams } of registered) this.markBuilt(id, teams)
  }

  /** The teams whose apps' builds were queued for a device once it reached them. */
  private built(device: number): string[] {
    const row = this.db
      .prepare('SELECT value FROM apple_cache WHERE key=?')
      .get(`built:${device}`) as { value: string } | undefined
    return row == null ? [] : (JSON.parse(row.value) as string[])
  }

  private markBuilt(device: number, teams: string[]): void {
    const all = [...new Set([...this.built(device), ...teams])].sort()
    this.db
      .prepare(
        'INSERT INTO apple_cache(key,value,fetched_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,fetched_at=excluded.fetched_at',
      )
      .run(`built:${device}`, JSON.stringify(all), this.options.master.now())
  }

  /** Makes the profiles that list devices again, each with every enabled device. */
  private async remake(
    changed: Map<string, Set<ApplePlatform>>,
  ): Promise<void> {
    for (const [team, platforms] of [...changed].sort(([a], [b]) =>
      a.localeCompare(b),
    ))
      for (const platform of [...platforms].sort()) {
        await this.options.apple.profiles.devices(team, platform, true)
        const profiles = this.db
          .prepare(
            "SELECT DISTINCT bundle_id,distribution FROM apple_profiles WHERE team_id=? AND platform=? AND distribution IN ('development','adHoc') AND deleted_at IS NULL ORDER BY bundle_id,distribution",
          )
          .all(team, platform) as Array<{
          bundle_id: string
          distribution: 'development' | 'adHoc'
        }>
        for (const profile of profiles)
          await this.options.apple.profiles
            .ensure({
              team,
              bundleId: profile.bundle_id,
              distribution: profile.distribution,
              platform,
            })
            .catch((error: unknown) => {
              this.options.log?.(
                `Could not make the ${profile.distribution} profile of ${profile.bundle_id} again: ${(error as Error).message}`,
              )
            })
      }
  }

  /**
   * Registers with a team just connected to this master, or just set up,
   * every registered device whose class one of its apps fits, then makes
   * the team's profiles again. A device whose note named only this team
   * loses the note once the team takes it.
   */
  join(team: string): Promise<void> {
    this.joining.add(team)
    return this.poke()
  }

  private async joins(): Promise<void> {
    for (const team of [...this.joining].sort()) {
      this.joining.delete(team)
      if (this.options.apple.connect(team) == null) continue
      const label = this.options.apple.teamLabel(team)
      const taking = (product: string): Project[] =>
        this.projectsFor(deviceClassOf(product))
          .filter((entry) => entry.teams.includes(team))
          .map((entry) => entry.project)
      // A device that failed only because no connected team signed for it
      // goes through registration again, now that this one does.
      const stranded = this.db
        .prepare(
          "SELECT id,product FROM devices WHERE status='error' AND substr(message,1,?)=? ORDER BY id",
        )
        .all(NO_TEAM_NOTE.length, NO_TEAM_NOTE) as Array<{
        id: number
        product: string
      }>
      for (const device of stranded)
        if (taking(device.product).length > 0) {
          this.setStatus(device.id, 'pending')
          this.again = true
        }
      const devices = this.db
        .prepare(
          "SELECT d.id,d.udid,d.product,d.message,(SELECT name FROM account_devices WHERE device_id=d.id ORDER BY created_at LIMIT 1) name FROM devices d WHERE d.status='registered' ORDER BY d.id",
        )
        .all() as Array<{
        id: number
        udid: string
        product: string
        message: string
        name: string | null
      }>
      const platforms = new Set<ApplePlatform>()
      const projects = new Set<Project>()
      // Devices whose builds this team's apps never had.
      const took: number[] = []
      let retry = false
      for (const device of devices) {
        const deviceClass = deviceClassOf(device.product)
        const apps = taking(device.product)
        if (apps.length === 0) continue
        const rest = withoutRefusal(device.message, label)
        try {
          await this.registerDevice(team, device)
        } catch (error) {
          const attempts = (this.joinAttempts.get(team) ?? 0) + 1
          if (!isFinal(error) && attempts < ATTEMPTS) {
            retry = true
            continue
          }
          // Refused for good: the device's note names the team, and Retry applies.
          this.setStatus(
            device.id,
            'registered',
            [
              rest,
              `${TEAM_REFUSED_NOTE}${label}, so its apps cannot install on this device: ${refusal(error)}`,
            ]
              .filter((part) => part !== '')
              .join(' ')
              .slice(0, 500),
          )
          continue
        }
        for (const platform of applePlatforms)
          if (deviceClasses[platform].includes(deviceClass ?? ''))
            platforms.add(platform)
        if (!this.built(device.id).includes(team)) {
          for (const project of apps) projects.add(project)
          took.push(device.id)
        }
        // The team took it: its sentence, if any, leaves the note.
        if (rest !== device.message)
          this.setStatus(device.id, 'registered', rest)
      }
      if (retry) {
        // Apple was busy or unreachable: the next pass tries the team again.
        this.joinAttempts.set(team, (this.joinAttempts.get(team) ?? 0) + 1)
        this.joining.add(team)
      } else this.joinAttempts.delete(team)
      if (platforms.size > 0)
        try {
          await this.remake(new Map([[team, platforms]]))
        } catch (error) {
          // The next pass makes them again; a queued build makes its own anyway.
          this.options.log?.(
            `Could not make ${label}'s profiles again: ${(error as Error).message}`,
          )
          this.joining.add(team)
        }
      if (projects.size > 0) this.queueBuilds([...projects])
      for (const id of took) this.markBuilt(id, [team])
    }
  }

  private attempt(device: number): number {
    const key = `attempts:${device}`
    const row = this.db
      .prepare('SELECT value FROM apple_cache WHERE key=?')
      .get(key) as { value: string } | undefined
    const attempts = Number(row?.value ?? 0) + 1
    this.db
      .prepare(
        'INSERT INTO apple_cache(key,value,fetched_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,fetched_at=excluded.fetched_at',
      )
      .run(key, String(attempts), this.options.master.now())
    return attempts
  }

  /**
   * Registers a device with a team unless Apple already has it; true when
   * it registered it. Test devices' WebDriverAgent signing uses it too.
   */
  async registerDevice(
    team: string,
    device: { udid: string; product: string; name: string | null },
  ): Promise<boolean> {
    const connect = this.options.apple.connect(team)
    if (connect == null)
      throw new Error(`Team ${team} has no App Store Connect key`)
    const known = await connect.all<{ udid: string }>(
      `/v1/devices?filter[udid]=${encodeURIComponent(device.udid)}`,
    )
    if (known.some((entry) => entry.attributes.udid === device.udid))
      return false
    await connect.request('POST', '/v1/devices', {
      data: {
        type: 'devices',
        attributes: {
          name: (device.name ?? device.product)
            .replace(/[^A-Za-z0-9 ’'._-]/g, ' ')
            .slice(0, 50),
          udid: device.udid,
          platform: 'IOS',
        },
      },
    })
    return true
  }

  /**
   * Builds that can install on the new device: each iOS project's automatic
   * branches whose build, as the branch's last push setup recorded it, runs
   * when a device is registered, at their last seen commit, one waiting job
   * per branch and at most `MAX_DEVICE_BRANCHES` per project (the default
   * branch, then exact rules', then the most recently set up); and the
   * workflows that run when a device is registered. A branch whose triggers
   * the master does not know gets none: its next run makes its profiles
   * with the device anyway.
   */
  queueBuilds(projects: Project[]): void {
    for (const project of projects) {
      const exact = project.rules
        .filter((rule) => rule.mode === 'automatic' && !isGlob(rule.pattern))
        .map((rule) => rule.pattern)
      const rank = (branch: string): number =>
        branch === project.defaultBranch
          ? -1
          : exact.includes(branch)
            ? exact.indexOf(branch)
            : exact.length
      const branches = (
        this.db
          .prepare(
            'SELECT branch,observed_commit,device_registered FROM automatic_branches WHERE project_id=? AND observed_commit IS NOT NULL AND device_registered IS NOT NULL ORDER BY device_registered DESC,branch',
          )
          .all(project.id) as Array<{ branch: string; observed_commit: string }>
      )
        .filter(
          (entry) => ruleFor(project.rules, entry.branch)?.mode === 'automatic',
        )
        .map((entry, order) => ({ ...entry, order }))
        .sort((a, b) => rank(a.branch) - rank(b.branch) || a.order - b.order)
      let queued = 0
      for (const entry of branches) {
        if (queued >= MAX_DEVICE_BRANCHES) break
        const waiting = this.db
          .prepare(
            "SELECT 1 FROM jobs WHERE project_id=? AND branch=? AND status IN ('queued','running') LIMIT 1",
          )
          .get(project.id, entry.branch)
        if (waiting != null) continue
        this.options.jobs.create(project, entry.branch, 'deviceRegistered', {
          commit: entry.observed_commit,
        })
        queued++
      }
    }
    this.options.scheduler.deviceRegistered()
    this.options.scheduler.poke()
  }

  /** "Prepare for this device": a job pinned to the build's branch and commit. */
  private prepares(): void {
    const requests = this.db
      .prepare(
        "SELECT r.id,b.branch,b.commit_hash,b.platform,pa.project_id FROM device_build_requests r JOIN builds b ON b.id=r.build_id LEFT JOIN project_apps pa ON pa.app_id=b.app_id WHERE r.status='pending' ORDER BY r.id",
      )
      .all() as Array<{
      id: number
      branch: string
      commit_hash: string | null
      platform: string
      project_id: number | null
    }>
    for (const request of requests) {
      const fail = (message: string): void => {
        this.db
          .prepare(
            "UPDATE device_build_requests SET status='error',message=? WHERE id=?",
          )
          .run(message, request.id)
      }
      const project = this.options.projects
        .list()
        .find((entry) => entry.id === request.project_id)
      if (project == null) {
        fail('The build belongs to no project on this master')
        continue
      }
      if (
        request.commit_hash == null ||
        !/^[0-9a-f]{40}$/.test(request.commit_hash)
      ) {
        fail('The build has no commit to rebuild')
        continue
      }
      const job = this.options.jobs.create(project, request.branch, 'request', {
        commit: request.commit_hash,
      })
      this.db
        .prepare(
          "UPDATE device_build_requests SET status='queued',message=? WHERE id=?",
        )
        .run(job.id, request.id)
    }
    if (requests.length > 0) this.options.scheduler.poke()
  }
}
