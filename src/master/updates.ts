import { createReadStream } from 'node:fs'
import { compareSemver, major } from '../release/install.js'
import type { FullInventory } from '../worker/inventory.js'
import type { NodeRegistry } from './nodes.js'
import type { Releases } from './releases.js'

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

/**
 * Pushes the current release to each idle worker that runs an older version
 * of the same major version, signed with the master's key. Pool machines
 * are left to their pools, which replace one older than the master. A
 * master that updated itself holds only its own platform's tarball: when a
 * worker needs another, the whole release is downloaded once (again after
 * `FETCH_RETRY_MS` when that fails) and the worker gets it on that tick.
 */
export class Updates {
  private readonly states = new Map<string, UpdateState>()
  /** Workers an update is on its way to: from the busy check through the push. */
  private readonly inFlight = new Set<string>()
  private timer: NodeJS.Timeout | undefined

  constructor(
    private readonly registry: NodeRegistry,
    private readonly releases: Releases,
    private readonly inventory: (
      fingerprint: string,
    ) => FullInventory | undefined,
    /** Whether a worker has a stage or setup run in progress. */
    private readonly busy: (fingerprint: string) => boolean,
    private readonly now: () => number = Date.now,
    /** Whether a worker is a pool machine. */
    private readonly pooled: (fingerprint: string) => boolean = () => false,
    /** Downloads a release's every platform into the store (GitHub). */
    private readonly fetchRelease?: (version: string) => Promise<unknown>,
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

  state(fingerprint: string): UpdateState | undefined {
    return this.states.get(fingerprint)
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
    await Promise.all(
      this.registry
        .list()
        .filter(
          (node) => node.role === 'worker' && !this.pooled(node.fingerprint),
        )
        .map(async (node) => {
          const inventory = this.inventory(node.fingerprint)
          if (inventory == null || this.registry.link(node.fingerprint) == null)
            return
          const state = this.states.get(node.fingerprint)
          if (compareSemver(current, inventory.version) <= 0) {
            // The helper restarts a system install before its worker can
            // answer; the worker coming back on that version is the answer.
            if (
              state != null &&
              state.status !== 'installed' &&
              compareSemver(inventory.version, state.version) >= 0
            )
              this.states.set(node.fingerprint, {
                version: state.version,
                status: 'installed',
                at: this.now(),
              })
            return
          }
          if (state?.version === current && state.status !== 'failed') return
          // A failed push is retried after a minute, in case the worker was only busy.
          if (state?.version === current && this.now() - state.at < 60_000)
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
          if (this.busy(node.fingerprint)) return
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
            if (this.busy(node.fingerprint)) return
            await this.push(node.fingerprint, current, platform)
          } finally {
            this.inFlight.delete(node.fingerprint)
          }
        }),
    )
  }

  async push(
    fingerprint: string,
    version: string,
    platform: string,
  ): Promise<UpdateState> {
    const set = (
      status: UpdateState['status'],
      reason?: string,
    ): UpdateState => {
      const state = {
        version,
        status,
        ...(reason == null ? {} : { reason }),
        at: this.now(),
      }
      this.states.set(fingerprint, state)
      return state
    }
    const signed = await this.releases.signed(version, platform)
    if (signed == null)
      return set('failed', `Release ${version} has no ${platform} tarball`)
    const link = this.registry.link(fingerprint)
    if (link == null) return set('failed', 'The worker is not connected')
    set('sending')
    const { file, signature, ...manifest } = signed
    const stream = link.openStream('update.install', { manifest, signature })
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
        resolve(set('failed', reason))
      })
    })
    try {
      for await (const chunk of createReadStream(file))
        await stream.write(chunk as Buffer)
      stream.end()
    } catch {
      // The worker refused before the whole tarball went; its reason comes with the abort.
    }
    return await answer
  }
}
