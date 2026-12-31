import { createReadStream } from 'node:fs'
import { compareSemver, major } from '../release/install.js'
import type { FullInventory } from '../worker/inventory.js'
import { noHelperForRelease } from '../node/service.js'
import { LINK_CLOSED, LinkError } from '../link/link.js'
import { IN_PROCESS, type NodeRecord, type NodeRegistry } from './nodes.js'
import type { Releases } from './releases.js'

/** A node's last update by this master. A host's stays `sending` until it links on the release. */
export interface UpdateState {
  version: string
  status: 'sending' | 'installed' | 'failed'
  reason?: string
  at: number
}

/** The tarball platform of a worker, from its inventory. */
export const inventoryPlatform = (
  inventory: Pick<FullInventory, 'os' | 'arch'>,
): string =>
  `${inventory.os === 'macos' ? 'darwin' : 'linux'}-${inventory.arch}`

/** How long after a failed download of a release's other platforms the next one waits. */
export const FETCH_RETRY_MS = 10 * 60_000

/** How long a node has to come back on the release it was sent, or asked for. */
export const UPDATE_WAIT_MS = 20 * 60_000
/** How long after a failure a host is asked for the same release again. */
export const HOST_RETRY_MS = 60 * 60_000
/** How long after its refusal a host that links again is asked again. */
export const RELINK_RETRY_MS = 60_000
/** How long after a failed push a worker is sent the release again. */
const PUSH_RETRY_MS = 60_000
/** A refusal for want of the helper, in the words of any Mason release. */
const lacksHelper = /no privileged helper|privileged helper is not installed/
/**
 * After this many timeouts in a row for one release, a host whose update
 * holds its computer's workers is asked once a day.
 */
export const HELD_TRIES = 3
const HELD_RETRY_MS = 24 * 60 * 60_000

/**
 * Whether a host's updater restarts every Mason service on its computer,
 * not the host alone: Mason 2.17 and earlier.
 */
const restartsAll = (version: string): boolean =>
  compareSemver(version, '2.18.0-0') < 0

/**
 * Pushes the current release to each idle worker that runs an older version
 * of the same major version, signed with the master's key. Pool machines
 * are left to their pools, which replace one older than the master. A
 * master that updated itself holds only its own platform's tarball: when a
 * worker needs another, the whole release is downloaded once (again after
 * `FETCH_RETRY_MS` when that fails) and the worker gets it on that tick. A
 * system install without the privileged helper, which would install the
 * release, is sent nothing until it has one.
 *
 * A host that no cloud account manages is asked to install the release
 * itself (`node.update`): its updater downloads and installs it as root and
 * restarts it. A worker may share the host's computer: the two are never
 * updated at once, since both install into the same directory. The updater
 * of Mason 2.17 and earlier also restarts every Mason service there, so such
 * a host is asked only while the worker is idle, and the worker takes no new
 * stage (`holds`) until the host is back.
 */
export class Updates {
  private readonly states = new Map<string, UpdateState>()
  /** Workers an update is on its way to: from the busy check through the push. */
  private readonly inFlight = new Set<string>()
  /** Hosts being updated, from before the busy check, and whether each holds its computer's workers. */
  private readonly holding = new Map<string, boolean>()
  /** How often in a row a host did not come back on a release. */
  private readonly timeouts = new Map<
    string,
    { version: string; count: number }
  >()
  /** Hosts whose last update was refused, not timed out, and whether each has linked again since. */
  private readonly refused = new Map<string, boolean>()
  /** The release a worker runs that it was sent again, to correct its files, and when that failed. */
  private readonly resent = new Map<
    string,
    { version: string; failedAt?: number }
  >()
  private timer: NodeJS.Timeout | undefined

  constructor(
    private readonly registry: NodeRegistry,
    private readonly releases: Releases,
    private readonly inventory: (
      fingerprint: string,
    ) => FullInventory | undefined,
    /** Whether a worker has a stage, a setup run or work on its VMs in progress. */
    private readonly busy: (fingerprint: string) => boolean,
    private readonly now: () => number = Date.now,
    /** Whether a worker is a pool machine. */
    private readonly pooled: (fingerprint: string) => boolean = () => false,
    /** Downloads a release's every platform into the store (GitHub). */
    private readonly fetchRelease?: (version: string) => Promise<unknown>,
    /** Whether a host is a cloud account's, which `CloudHosts` updates. */
    private readonly cloudHost: (fingerprint: string) => boolean = () => false,
  ) {}

  /** The last download of each version's other platforms: when, and why it failed. */
  private readonly fetches = new Map<
    string,
    { at: number; running?: Promise<void>; error?: string }
  >()

  /**
   * Makes sure the store has the version's tarball for a platform, downloading
   * the release when it lacks it; one download at a time per version, none
   * again within `FETCH_RETRY_MS` of a failed one, and none again after one
   * that worked: what the release lacks then, it lacks. Returns why it
   * could not, or undefined once the tarball is there.
   */
  private async ensurePlatform(
    version: string,
    platform: string,
  ): Promise<string | undefined> {
    if (this.releases.platforms(version).includes(platform)) return undefined
    const missing = `Release ${version} has no ${platform} tarball`
    if (this.fetchRelease == null) return missing
    let fetch = this.fetches.get(version)
    if (
      fetch?.running == null &&
      (fetch == null ||
        (fetch.error != null && this.now() - fetch.at >= FETCH_RETRY_MS))
    ) {
      const entry: { at: number; running?: Promise<void>; error?: string } = {
        at: this.now(),
      }
      entry.running = this.fetchRelease(version).then(
        () => {
          delete entry.running
        },
        (error: unknown) => {
          entry.error = (error as Error).message
          delete entry.running
        },
      )
      this.fetches.set(version, entry)
      fetch = entry
    }
    await fetch?.running
    if (this.releases.platforms(version).includes(platform)) return undefined
    return fetch?.error == null
      ? missing
      : `${missing}, and downloading it failed: ${fetch.error}`
  }

  /** The release nodes are upgraded to. Reading it scans the store: a caller that asks about many nodes reads it once. */
  current(): string | undefined {
    return this.releases.current()
  }

  /** A node's last update. One that failed for a release that is not the current one says nothing now. */
  state(
    fingerprint: string,
    releases: { current: string | undefined } = { current: this.current() },
  ): UpdateState | undefined {
    const state = this.states.get(fingerprint)
    return state?.status === 'failed' && state.version !== releases.current
      ? undefined
      : state
  }

  private set(
    fingerprint: string,
    version: string,
    status: UpdateState['status'],
    reason?: string,
  ): UpdateState {
    const state = {
      version,
      status,
      ...(reason == null ? {} : { reason }),
      at: this.now(),
    }
    this.states.set(fingerprint, state)
    return state
  }

  /** Whether a node was sent, or asked for, a release and may still take it. */
  private sending(fingerprint: string): boolean {
    const state = this.states.get(fingerprint)
    return state?.status === 'sending' && this.now() - state.at < UPDATE_WAIT_MS
  }

  /**
   * Whether a worker takes no new stage: the host on its computer is being
   * updated, which restarts the worker too.
   */
  holds(fingerprint: string): boolean {
    return this.besideUpdate(fingerprint, true)
  }

  /** Whether the host on a worker's computer is being updated; with `restarts`, only one that restarts the worker. */
  private besideUpdate(fingerprint: string, restarts = false): boolean {
    if (this.holding.size === 0) return false
    const hostname = this.registry.hostname(fingerprint)
    if (hostname == null) return false
    for (const [host, all] of this.holding)
      if (
        (all || !restarts) &&
        this.registry.hostname(host) === hostname &&
        (this.inFlight.has(host) || this.sending(host))
      )
        return true
    return false
  }

  /**
   * The worker a host's update waits for: one on its computer that runs a
   * stage, when the update would restart it, or is being updated. A worker
   * that has not linked since the master started may be on any computer, so
   * it counts while it is busy.
   */
  private waitsOn(host: string, nodes: NodeRecord[]): NodeRecord | undefined {
    const hostname = this.registry.hostname(host)
    const running = this.registry.link(host)?.peer?.version
    const restarts = running == null || restartsAll(running)
    return nodes.find((node) => {
      if (node.role !== 'worker') return false
      const own = this.registry.hostname(node.fingerprint)
      if (own == null) return restarts && this.busy(node.fingerprint)
      return (
        own === hostname &&
        ((restarts && this.busy(node.fingerprint)) ||
          this.inFlight.has(node.fingerprint) ||
          this.sending(node.fingerprint))
      )
    })
  }

  /**
   * The release a linked host is to be asked for now, if any. The caller
   * checks its major version, so the check says why one is not asked for.
   */
  private due(
    node: NodeRecord,
    current: string | undefined,
  ): string | undefined {
    const running = this.registry.link(node.fingerprint)?.peer?.version
    if (
      current == null ||
      running == null ||
      compareSemver(current, running) <= 0 ||
      this.inFlight.has(node.fingerprint)
    )
      return undefined
    const state = this.states.get(node.fingerprint)
    if (state?.status === 'sending') return undefined
    const timeouts = this.timeouts.get(node.fingerprint)
    const pause =
      restartsAll(running) &&
      timeouts?.version === current &&
      timeouts.count >= HELD_TRIES
        ? HELD_RETRY_MS
        : HOST_RETRY_MS
    if (
      state?.status === 'failed' &&
      state.version === current &&
      this.now() - state.at < pause
    )
      return undefined
    return current
  }

  /**
   * The name of the worker a host's update waits for, when it would be asked
   * but for that. A caller that asks about many nodes passes the list and the
   * current release, read once.
   */
  waitsFor(
    fingerprint: string,
    nodes: NodeRecord[] = this.registry.list(),
    releases: { current: string | undefined } = { current: this.current() },
  ): string | undefined {
    const node = nodes.find((entry) => entry.fingerprint === fingerprint)
    if (node?.role !== 'host' || this.cloudHost(fingerprint)) return undefined
    const version = this.due(node, releases.current)
    if (version == null || major(version) !== major(node.version))
      return undefined
    return this.waitsOn(fingerprint, nodes)?.name
  }

  /**
   * Whether a worker is sent the release it runs again: the root helper of
   * Mason 2.17 or earlier installed it with files of another account, and the
   * helper that runs now installs them as root's. Once for a release, and
   * again an hour after a push that failed, one whose link closed and that
   * left the files as they were included.
   */
  private resends(node: NodeRecord, current: string): boolean {
    const inventory = this.inventory(node.fingerprint)
    if (
      node.host === IN_PROCESS ||
      inventory?.version !== current ||
      inventory.files?.renewable !== true ||
      inventory.helper !== 'ready'
    )
      return false
    const last = this.resent.get(node.fingerprint)
    return (
      last?.version !== current ||
      (last.failedAt != null && this.now() - last.failedAt >= HOST_RETRY_MS)
    )
  }

  /** Whether a worker still has the files that the release it was sent again was to correct. */
  private uncorrected(
    fingerprint: string,
    inventory: FullInventory,
    state: UpdateState | undefined,
  ): boolean {
    return (
      state?.version === inventory.version &&
      this.resent.get(fingerprint)?.version === state.version &&
      inventory.files?.renewable === true
    )
  }

  /**
   * A node linked again. A person may have done what a host's refusal asked
   * for, so it is asked again then, a minute after the refusal at the
   * earliest. One that did not come back in time keeps its pause.
   */
  linked(fingerprint: string): void {
    if (this.refused.has(fingerprint)) this.refused.set(fingerprint, true)
  }

  /** Settles a host's last request, then asks it for the current release when it is behind. */
  private async follow(
    node: NodeRecord,
    nodes: NodeRecord[],
    current: string,
  ): Promise<void> {
    const { fingerprint } = node
    const link = this.registry.link(fingerprint)
    const running = link?.peer?.version
    const state = this.states.get(fingerprint)
    if (state != null && state.status !== 'installed') {
      if (running != null && compareSemver(running, state.version) >= 0) {
        this.set(fingerprint, state.version, 'installed')
        this.holding.delete(fingerprint)
        this.timeouts.delete(fingerprint)
      } else if (state.status === 'sending' && !this.sending(fingerprint)) {
        this.set(
          fingerprint,
          state.version,
          'failed',
          `It did not come back on ${state.version}, which a host installs from GitHub: the release must be published there`,
        )
        const last = this.timeouts.get(fingerprint)
        this.timeouts.set(fingerprint, {
          version: state.version,
          count: last?.version === state.version ? last.count + 1 : 1,
        })
        this.holding.delete(fingerprint)
      }
    } else if (
      state != null &&
      running != null &&
      compareSemver(running, state.version) < 0
    )
      // Someone put an older release back: that update says nothing of it now.
      this.states.delete(fingerprint)
    if (
      running != null &&
      state?.status === 'failed' &&
      this.states.get(fingerprint) === state &&
      this.refused.get(fingerprint) === true &&
      this.now() - state.at >= RELINK_RETRY_MS
    )
      this.states.delete(fingerprint)
    const version = this.due(node, current)
    if (version == null || link == null || running == null) return
    if (major(version) !== major(running)) {
      this.set(
        fingerprint,
        version,
        'failed',
        `${node.name} runs ${running}; ${version} is another major version`,
      )
      this.refused.set(fingerprint, false)
      return
    }
    // Held before the busy check: no stage starts on this computer between
    // that check and the request.
    this.inFlight.add(fingerprint)
    this.holding.set(fingerprint, restartsAll(running))
    let asked = false
    try {
      if (this.waitsOn(fingerprint, nodes) != null) return
      asked = true
      this.set(fingerprint, version, 'sending')
      this.refused.delete(fingerprint)
      await link.request('node.update', { version })
    } catch (error) {
      // With no answer the host may have taken it: it comes back or times out.
      if (
        error instanceof LinkError &&
        (error.code === 'closed' || error.code === 'timeout')
      )
        return
      this.set(fingerprint, version, 'failed', (error as Error).message)
      this.refused.set(fingerprint, false)
      asked = false
    } finally {
      this.inFlight.delete(fingerprint)
      if (!asked) this.holding.delete(fingerprint)
    }
  }

  start(intervalMs = 30_000): void {
    this.timer = setInterval(() => {
      void this.tick()
    }, intervalMs)
    this.timer.unref()
  }
  stop(): void {
    clearInterval(this.timer)
  }

  async tick(): Promise<void> {
    const current = this.releases.current()
    if (current == null) return
    const nodes = this.registry.list()
    await Promise.all([
      ...nodes
        .filter(
          (node) => node.role === 'host' && !this.cloudHost(node.fingerprint),
        )
        .map(async (node) => await this.follow(node, nodes, current)),
      ...nodes
        .filter(
          (node) => node.role === 'worker' && !this.pooled(node.fingerprint),
        )
        .map(async (node) => {
          const inventory = this.inventory(node.fingerprint)
          if (inventory == null || this.registry.link(node.fingerprint) == null)
            return
          let state = this.states.get(node.fingerprint)
          if (compareSemver(current, inventory.version) <= 0) {
            const uncorrected = this.uncorrected(
              node.fingerprint,
              inventory,
              state,
            )
            // Its link closed as it was sent the release again. The helper may
            // still be installing it, and says nothing when it is not.
            if (
              uncorrected &&
              state?.status === 'sending' &&
              !this.inFlight.has(node.fingerprint) &&
              !this.sending(node.fingerprint)
            ) {
              this.set(
                node.fingerprint,
                state.version,
                'failed',
                `Its files are still not root’s after it was sent ${state.version} again`,
              )
              this.resent.set(node.fingerprint, {
                version: state.version,
                failedAt: this.now(),
              })
              return
            }
            // The helper restarts a system install before its worker can
            // answer; the worker coming back on that version is the answer.
            if (
              state != null &&
              state.status !== 'installed' &&
              !uncorrected &&
              compareSemver(inventory.version, state.version) >= 0 &&
              !(
                this.inFlight.has(node.fingerprint) &&
                this.resent.has(node.fingerprint)
              )
            )
              this.states.set(node.fingerprint, {
                version: state.version,
                status: 'installed',
                at: this.now(),
              })
            if (!this.resends(node, current)) return
            // A state for this release is of the push that installed it.
            state = undefined
          }
          if (
            state?.status === 'sending' &&
            !this.sending(node.fingerprint) &&
            !this.inFlight.has(node.fingerprint)
          )
            // Its link closed as it took the tarball, and it came back as it was.
            state = this.set(
              node.fingerprint,
              state.version,
              'failed',
              `It did not come back on ${state.version}`,
            )
          if (state?.version === current && state.status !== 'failed') return
          // A failed push is retried after a minute, in case the worker was
          // only busy, but one refused for want of the helper after an hour,
          // or once the helper is there.
          const helperless = inventory.helper === 'missing'
          if (
            state?.version === current &&
            this.now() - state.at <
              (helperless && lacksHelper.test(state.reason ?? '')
                ? HOST_RETRY_MS
                : PUSH_RETRY_MS)
          )
            return
          if (major(current) !== major(inventory.version)) {
            this.states.set(node.fingerprint, {
              version: current,
              status: 'failed',
              reason: `${node.name} runs ${inventory.version}; ${current} is another major version`,
              at: this.now(),
            })
            return
          }
          if (helperless && inventory.install === 'system') {
            this.set(
              node.fingerprint,
              current,
              'failed',
              noHelperForRelease(node.host === IN_PROCESS),
            )
            return
          }
          if (
            this.busy(node.fingerprint) ||
            this.besideUpdate(node.fingerprint)
          )
            return
          // One update at a time per worker: a tick that comes while the
          // tarball downloads or goes out leaves the worker to that one.
          if (this.inFlight.has(node.fingerprint)) return
          this.inFlight.add(node.fingerprint)
          try {
            const platform = inventoryPlatform(inventory)
            const lacking = await this.ensurePlatform(current, platform)
            if (lacking != null) {
              this.states.set(node.fingerprint, {
                version: current,
                status: 'failed',
                reason: lacking,
                at: this.now(),
              })
              return
            }
            // The download may have taken minutes: the worker may have taken a stage since.
            if (
              this.busy(node.fingerprint) ||
              this.besideUpdate(node.fingerprint)
            )
              return
            const again = inventory.version === current
            if (again) this.resent.set(node.fingerprint, { version: current })
            const { status } = await this.push(
              node.fingerprint,
              current,
              platform,
            )
            if (again && status === 'failed')
              this.resent.set(node.fingerprint, {
                version: current,
                failedAt: this.now(),
              })
          } finally {
            this.inFlight.delete(node.fingerprint)
          }
        }),
    ])
  }

  async push(
    fingerprint: string,
    version: string,
    platform: string,
  ): Promise<UpdateState> {
    const set = (status: UpdateState['status'], reason?: string): UpdateState =>
      this.set(fingerprint, version, status, reason)
    const signed = await this.releases.signed(version, platform)
    if (signed == null)
      return set('failed', `Release ${version} has no ${platform} tarball`)
    const link = this.registry.link(fingerprint)
    if (link == null) return set('failed', 'The worker is not connected')
    set('sending')
    const { file, signature, ...manifest } = signed
    const stream = link.openStream('update.install', { manifest, signature })
    let sent = false
    const answer = new Promise<UpdateState>((resolve) => {
      let reply = ''
      stream.on('data', (chunk: Buffer) => {
        reply += chunk.toString()
      })
      stream.once('end', () => {
        stream.end()
        resolve(
          reply.includes('"installed"')
            ? set('installed')
            : set('failed', 'The worker gave no answer'),
        )
      })
      stream.once('abort', (reason: string) => {
        // A helper restarts a system install before its worker can answer:
        // the worker comes back on the release, or `tick` says it did not.
        const state = this.states.get(fingerprint)
        resolve(
          sent && reason === LINK_CLOSED && state?.status === 'sending'
            ? state
            : set('failed', reason),
        )
      })
    })
    try {
      for await (const chunk of createReadStream(file))
        await stream.write(chunk as Buffer)
      sent = true
      stream.end()
    } catch {
      // The worker refused before the whole tarball went; its reason comes with the abort.
    }
    return await answer
  }
}
