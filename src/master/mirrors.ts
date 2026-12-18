import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { baseEnvironment } from '../builder/config.js'

const run = promisify(execFile)

/** How the master reaches a repository: a git URL with its credential environment, and the LFS endpoint. */
export interface Remote {
  url: string
  env: NodeJS.ProcessEnv
  lfs?: { url: string; headers: Record<string, string> }
}
export type RemoteResolver = (repository: string) => Promise<Remote>

/** `owner/name` of a normalized GitHub repository URL. */
export function repositoryName(repository: string): string {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(
      repository,
    )
  if (match == null) throw new Error('Not a GitHub repository')
  return `${match[1]}/${match[2]}`
}

/** The LFS endpoint and header of a GitHub remote reached with a token or App credential. */
export function githubLfs(remote: {
  url: string
  env: NodeJS.ProcessEnv
}): Remote['lfs'] {
  const header =
    remote.env.GIT_CONFIG_KEY_0 === 'http.https://github.com/.extraheader'
      ? remote.env.GIT_CONFIG_VALUE_0
      : undefined
  if (header == null || !remote.url.startsWith('https://github.com/'))
    return undefined
  return {
    url: `${remote.url.replace(/\.git$/, '')}.git/info/lfs`,
    headers: { Authorization: header.replace(/^AUTHORIZATION: /i, '') },
  }
}

const sha = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/

/** A branch of a mirror: its name and its head's committer date, in seconds. */
export interface MirrorBranch {
  name: string
  at: number
}

/** A repository with no mirror yet whose first fetch failed. */
export class MirrorUnavailable extends Error {}

/** The clock a mirror's branch refresh reads: real by default, fake in tests. */
export interface MirrorClock {
  now: () => number
  /** Resolves once `ms` have passed. */
  after: (ms: number) => Promise<void>
}

const realClock: MirrorClock = {
  now: () => Date.now(),
  after: async (ms) =>
    await new Promise((resolve) => setTimeout(resolve, ms).unref()),
}

/** How old a mirror's last fetch may be before a branch read refreshes it. */
export const BRANCHES_STALE_MS = 60_000
/** How long a branch refresh's fetch may take. */
export const BRANCHES_FETCH_MS = 20_000

/** How long a stopped git's helpers have to exit before they are killed. */
const STOP_GRACE_MS = 5_000

/**
 * Runs git as `execFile` does, but in a process group of its own. An abort,
 * or the timeout, stops git and every helper it started (`index-pack`, a
 * remote helper), and the promise settles only once they have all exited,
 * never while one may still write to the mirror.
 */
async function stoppableGit(
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number },
  signal: AbortSignal,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = spawn('git', args, {
      env: options.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    let stopped: Error | undefined
    let force: NodeJS.Timeout | undefined
    const kill = (name: NodeJS.Signals): void => {
      try {
        if (child.pid != null) process.kill(-child.pid, name)
      } catch {
        // The group has exited.
      }
    }
    const stop = (reason: Error): void => {
      if (stopped != null) return
      stopped = reason
      kill('SIGTERM')
      // A helper that ignores the terminate signal is killed.
      force = setTimeout(() => kill('SIGKILL'), STOP_GRACE_MS).unref()
    }
    const aborted = (): void => stop(new Error(`git ${args[2]} was stopped`))
    const timer = setTimeout(
      () => stop(new Error(`git ${args[2]} timed out`)),
      options.timeout,
    ).unref()
    const finish = (error?: Error): void => {
      clearTimeout(timer)
      clearTimeout(force)
      signal.removeEventListener('abort', aborted)
      if (error != null) reject(error)
      else resolve(stdout.trim())
    }
    child.on('error', (error) => {
      // Only a git that never started has no close to wait for.
      if (child.pid == null) finish(error)
    })
    /** After a stop, settles once no process of git's group is left, a helper that left its pipes included. */
    const whenGone = (reason: Error): void => {
      try {
        process.kill(-child.pid!, 0)
      } catch {
        return finish(reason)
      }
      setTimeout(() => whenGone(reason), 50)
    }
    child.on('close', (code) => {
      if (stopped != null) whenGone(stopped)
      else if (code !== 0)
        finish(
          new Error(`Command failed: git ${args.join(' ')}\n${stderr.trim()}`),
        )
      else finish()
    })
    if (signal.aborted) aborted()
    else signal.addEventListener('abort', aborted, { once: true })
  })
}

/**
 * Bare mirrors of each project's repositories in `<data>/mirrors`. The master
 * is the only node with repository credentials; workers fetch from these
 * mirrors over their links.
 */
export class Mirrors {
  private readonly locks = new Map<string, Promise<unknown>>()
  /** When each mirror last fetched every branch, by its directory. */
  private readonly fetchedAt = new Map<string, number>()
  /** The branch refresh under way, by mirror directory. */
  private readonly refreshing = new Map<string, Promise<void>>()
  /** The branches each mirror's last read listed, by its directory, with the fetch generation they were read at. */
  private readonly listed = new Map<
    string,
    { generation: number; branches: MirrorBranch[] }
  >()
  /** How many fetches of every branch each mirror has run, by its directory: its refs change only then. */
  private readonly generations = new Map<string, number>()
  /** The mirrors whose first fetch is under way. */
  private readonly creating = new Set<string>()
  constructor(
    readonly root: string,
    private readonly remote: RemoteResolver,
    private readonly clock: MirrorClock = realClock,
  ) {}

  dir(project: string, repository: string): string {
    return path.join(
      this.root,
      project,
      repositoryName(repository).replace('/', '__') + '.git',
    )
  }

  private async locked<T>(key: string, body: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    const next = previous.then(body, body)
    this.locks.set(
      key,
      next.catch(() => undefined),
    )
    return await next
  }

  private async git(
    dir: string,
    args: string[],
    env: NodeJS.ProcessEnv = baseEnvironment(),
    timeout = 30 * 60 * 1000,
    signal?: AbortSignal,
  ): Promise<string> {
    const options = { env: { ...env, GIT_TERMINAL_PROMPT: '0' }, timeout }
    // --git-dir: git never takes a parent directory's repository for a mirror that is not one yet.
    const at = ['-C', dir, '--git-dir=.']
    if (signal != null)
      return await stoppableGit([...at, ...args], options, signal)
    const { stdout } = await run('git', [...at, ...args], {
      ...options,
      maxBuffer: 16 * 1024 * 1024,
    })
    return stdout.trim()
  }

  async has(
    project: string,
    repository: string,
    commit: string,
  ): Promise<boolean> {
    const dir = this.dir(project, repository)
    if (!existsSync(dir) || !sha.test(commit)) return false
    try {
      await this.git(dir, ['cat-file', '-e', `${commit}^{commit}`])
      return true
    } catch {
      return false
    }
  }

  /**
   * Makes sure the mirror exists and holds `commit` (or, with a branch, its
   * newest commit, which is returned). Fetches every branch and tag first and
   * the commit itself if it is still missing.
   */
  async ensure(
    project: string,
    repository: string,
    want: { commit?: string; branch?: string } = {},
  ): Promise<string | undefined> {
    const dir = this.dir(project, repository)
    return await this.locked(dir, async () => {
      if (
        want.commit != null &&
        (await this.has(project, repository, want.commit))
      )
        return want.commit
      const remote = await this.remote(repository)
      await this.fetchAll(dir, remote)
      if (
        want.commit != null &&
        !(await this.has(project, repository, want.commit))
      )
        await this.git(
          dir,
          ['fetch', '--quiet', remote.url, want.commit],
          remote.env,
        ).catch(() => undefined)
      if (want.commit != null) {
        if (!(await this.has(project, repository, want.commit)))
          throw new Error(
            `${repositoryName(repository)} has no commit ${want.commit}`,
          )
        return want.commit
      }
      if (want.branch != null)
        return await this.git(dir, [
          'rev-parse',
          '--verify',
          `refs/heads/${want.branch}^{commit}`,
        ]).catch(() => {
          throw new Error(
            `${repositoryName(repository)} has no branch ${want.branch}`,
          )
        })
      return undefined
    })
  }

  /**
   * Makes the bare mirror if it is missing, then fetches every branch and tag
   * into it. `signal` stops the git under way and any not yet started. A
   * mirror it makes, an `ensure`'s included, counts as `creating` until its
   * first fetch ends, so `branches` waits for it rather than read a
   * half-made one, and is removed if that fetch fails.
   */
  private async fetchAll(
    dir: string,
    remote: Remote,
    timeout?: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const made = !existsSync(dir)
    const marked = made && !this.creating.has(dir)
    if (marked) this.creating.add(dir)
    try {
      if (made) {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const base = baseEnvironment()
        await this.git(
          dir,
          ['init', '--bare', '--quiet'],
          base,
          timeout,
          signal,
        )
        for (const setting of [
          'uploadpack.allowAnySHA1InWant',
          'uploadpack.allowFilter',
        ])
          await this.git(
            dir,
            ['config', setting, 'true'],
            base,
            timeout,
            signal,
          )
      }
      const started = this.clock.now()
      try {
        await this.git(
          dir,
          [
            'fetch',
            '--quiet',
            '--prune',
            remote.url,
            '+refs/heads/*:refs/heads/*',
            '+refs/tags/*:refs/tags/*',
          ],
          remote.env,
          timeout,
          signal,
        )
      } finally {
        // Even a failed fetch may have moved some refs: the next read lists them again.
        this.generations.set(dir, (this.generations.get(dir) ?? 0) + 1)
      }
      this.fetchedAt.set(dir, started)
    } catch (error) {
      if (made) rmSync(dir, { recursive: true, force: true })
      throw error
    } finally {
      if (marked) this.creating.delete(dir)
    }
  }

  /**
   * The repository's branches as the mirror holds them, newest committer
   * date first. It reads the refs as they stand, outside the mirror's lock,
   * and never waits on a fetch, except for a repository with no mirror yet,
   * whose first fetch it awaits for up to 20 seconds (`MirrorUnavailable`
   * when that fails or is still running; it runs on, and a later read finds
   * the mirror it made). When
   * the last fetch, an `ensure` included, is over a minute old, it starts
   * one refresh in the background that concurrent reads share. The refs
   * change only when a fetch runs, so reads between two fetches share one
   * `for-each-ref`.
   */
  async branches(project: string, repository: string): Promise<MirrorBranch[]> {
    const dir = this.dir(project, repository)
    const at = this.fetchedAt.get(dir)
    if (!existsSync(dir) || this.creating.has(dir)) {
      const made = await Promise.race([
        this.refresh(dir, repository).then(
          () => 'made' as const,
          (error: unknown) => {
            throw new MirrorUnavailable(
              `The master cannot fetch ${repositoryName(repository)}: ${(error as Error).message}`,
            )
          },
        ),
        this.clock.after(BRANCHES_FETCH_MS).then(() => 'waiting' as const),
      ])
      // The first fetch runs on; a later read finds its mirror.
      if (made === 'waiting')
        throw new MirrorUnavailable(
          `The master is still fetching ${repositoryName(repository)} for the first time`,
        )
    }
    // A mirror from before a restart has no fetch time: it refreshes too.
    else if (at == null || this.clock.now() - at > BRANCHES_STALE_MS)
      this.refresh(dir, repository).catch(() => undefined)
    const generation = this.generations.get(dir) ?? 0
    const kept = this.listed.get(dir)
    if (kept != null && kept.generation === generation) return kept.branches
    const listed = await this.git(dir, [
      'for-each-ref',
      '--sort=-committerdate',
      // lstrip, not short: short names a branch `heads/<name>` when a tag shares its name.
      '--format=%(refname:lstrip=2)%09%(committerdate:unix)',
      'refs/heads',
    ])
    const branches = listed
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => {
        const tab = line.lastIndexOf('\t')
        return { name: line.slice(0, tab), at: Number(line.slice(tab + 1)) }
      })
    // A fetch that landed during the read leaves this list a generation behind.
    this.listed.set(dir, { generation, branches })
    return branches
  }

  /** The branches the mirror's last `branches` read listed, if any. */
  lastBranches(
    project: string,
    repository: string,
  ): MirrorBranch[] | undefined {
    return this.listed.get(this.dir(project, repository))?.branches
  }

  /**
   * One fetch of every branch, shared by the reads that ask while it runs.
   * It waits its turn behind an `ensure`, and skips the fetch when one
   * landed within the last minute. A mirror's first fetch is a clone that
   * may take long: once the remote is known (within 20 seconds) it runs to
   * the end under `ensure`'s own timeout, and its mirror is removed only if
   * it fails. A refresh of a mirror that exists has 20 seconds. When they
   * run out, the git under way and every helper it started are stopped, and
   * the lock is released only once they have all exited, so no later fetch
   * shares the mirror with them.
   */
  private async refresh(dir: string, repository: string): Promise<void> {
    const running = this.refreshing.get(dir)
    if (running != null) return await running
    const refresh = this.locked(dir, async () => {
      const at = this.fetchedAt.get(dir)
      if (
        existsSync(dir) &&
        at != null &&
        this.clock.now() - at <= BRANCHES_STALE_MS
      )
        return
      if (!existsSync(dir)) return await this.create(dir, repository)
      const stop = new AbortController()
      /** The git work, once the remote is known; until then nothing touches the mirror. */
      let fetching: Promise<void> | undefined
      const fetched = (async (): Promise<'fetched'> => {
        const remote = await this.remote(repository)
        if (stop.signal.aborted) return 'fetched'
        fetching = this.fetchAll(dir, remote, BRANCHES_FETCH_MS, stop.signal)
        await fetching
        return 'fetched'
      })()
      const outcome = await Promise.race([
        fetched,
        this.clock.after(BRANCHES_FETCH_MS).then(() => 'expired' as const),
      ])
      if (outcome === 'expired') {
        stop.abort()
        fetched.catch(() => undefined)
        // Settles only once git and its helpers have exited.
        await fetching?.catch(() => undefined)
        throw new Error(
          `the fetch took over ${BRANCHES_FETCH_MS / 1000} seconds`,
        )
      }
    }).finally(() => this.refreshing.delete(dir))
    this.refreshing.set(dir, refresh)
    return await refresh
  }

  /**
   * A mirror's first fetch, under the mirror's lock: the remote must answer
   * within 20 seconds, then the clone has `ensure`'s timeout. A clone that
   * fails leaves no mirror behind (`fetchAll`).
   */
  private async create(dir: string, repository: string): Promise<void> {
    this.creating.add(dir)
    try {
      const remote = await Promise.race([
        this.remote(repository),
        this.clock.after(BRANCHES_FETCH_MS).then(() => {
          throw new Error(
            `the fetch took over ${BRANCHES_FETCH_MS / 1000} seconds`,
          )
        }),
      ])
      await this.fetchAll(dir, remote)
    } finally {
      this.creating.delete(dir)
    }
  }

  /** `git upload-pack` on a mirror, for one worker fetch over its link. */
  /** A file as it is at a commit, which the mirror fetches if it has to; undefined when the commit has none. */
  async show(
    project: string,
    repository: string,
    commit: string,
    file: string,
  ): Promise<string | undefined> {
    if (!sha.test(commit) || !/^[\w./-]+$/.test(file) || file.includes('..'))
      throw new Error('Name a commit and a file in it')
    await this.ensure(project, repository, { commit })
    return await this.git(this.dir(project, repository), [
      'show',
      `${commit}:${file}`,
    ]).catch(() => undefined)
  }

  /**
   * A file at a commit the mirror holds: its blob hash, and its text when
   * it is at most `maxBytes`. Undefined when the commit has no such file;
   * a symlink, a submodule or a failure to read the mirror throws, so it
   * is never taken for that.
   */
  async file(
    project: string,
    repository: string,
    commit: string,
    file: string,
    maxBytes: number,
  ): Promise<{ blob: string; text?: string } | undefined> {
    if (!sha.test(commit) || !/^[\w./-]+$/.test(file) || file.includes('..'))
      throw new Error('Name a commit and a file in it')
    const dir = this.dir(project, repository)
    const listed = await this.git(dir, [
      'ls-tree',
      '-l',
      '--full-tree',
      commit,
      '--',
      file,
    ])
    if (listed === '') return undefined
    // A symlink or a submodule is not the file's text: the caller cannot read it here.
    const entry = /^100(?:644|755) blob ([0-9a-f]+)\s+(\d+)\t/.exec(listed)
    if (entry == null) throw new Error(`${file} is not a regular file`)
    const [, blob, size] = entry
    if (Number(size) > maxBytes) return { blob: blob! }
    return {
      blob: blob!,
      text: await this.git(dir, ['cat-file', 'blob', blob!]),
    }
  }

  /**
   * The entries of a directory at a commit the mirror holds (`dir` empty
   * for the root, else a path of directories), or undefined when there is
   * no such directory.
   */
  async tree(
    project: string,
    repository: string,
    commit: string,
    dir: string,
  ): Promise<Array<{ mode: string; name: string }> | undefined> {
    if (
      !sha.test(commit) ||
      (dir !== '' && (!/^[\w./-]+$/.test(dir) || dir.includes('..')))
    )
      throw new Error('Name a commit and a directory in it')
    const listed = await this.git(this.dir(project, repository), [
      'ls-tree',
      '-z',
      dir === '' ? commit : `${commit}:${dir}`,
    ]).catch(() => undefined)
    if (listed == null) return undefined
    return listed
      .split('\0')
      .filter((line) => line !== '')
      .map((line) => {
        const tab = line.indexOf('\t')
        return { mode: line.split(' ')[0]!, name: line.slice(tab + 1) }
      })
  }

  /** Whether the master can reach a repository, and its default branch. */
  async defaultBranch(repository: string): Promise<string> {
    const remote = await this.remote(repository)
    const { stdout } = await run(
      'git',
      ['ls-remote', '--symref', remote.url, 'HEAD'],
      {
        env: { ...remote.env, GIT_TERMINAL_PROMPT: '0' },
        timeout: 60_000,
      },
    ).catch((error: unknown) => {
      throw new Error(
        `The master cannot read ${repositoryName(repository)}: ${String(
          (error as { stderr?: string }).stderr ?? (error as Error).message,
        )
          .trim()
          .split('\n')
          .pop()}`,
      )
    })
    const branch = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(stdout)?.[1]
    if (branch == null)
      throw new Error(`${repositoryName(repository)} has no default branch`)
    return branch
  }

  uploadPack(
    project: string,
    repository: string,
    protocol?: string,
  ): ChildProcess {
    const dir = this.dir(project, repository)
    if (!existsSync(dir)) throw new Error('No mirror for that repository')
    return spawn('git', ['upload-pack', '--strict', dir], {
      env: {
        ...baseEnvironment(),
        ...(protocol != null && /^version=[0-2]$/.test(protocol)
          ? { GIT_PROTOCOL: protocol }
          : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  }

  /** Creates a tag on `commit` in the mirror and pushes it with the master's credentials. */
  async pushTag(
    project: string,
    repository: string,
    name: string,
    commit: string,
    message?: string,
  ): Promise<void> {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(name) ||
      name.includes('..')
    )
      throw new Error('Invalid tag name')
    const dir = this.dir(project, repository)
    await this.locked(dir, async () => {
      const env = {
        ...baseEnvironment(),
        GIT_COMMITTER_NAME: 'Mason',
        GIT_COMMITTER_EMAIL: 'mason@localhost',
      }
      await this.git(
        dir,
        message == null
          ? ['tag', '--', name, commit]
          : ['tag', '-a', '-m', message, '--', name, commit],
        env,
      )
      const remote = await this.remote(repository)
      await this.git(
        dir,
        ['push', '--quiet', remote.url, `refs/tags/${name}:refs/tags/${name}`],
        remote.env,
      )
    })
  }

  /** Downloads one LFS object from the repository's LFS server. */
  async lfsObject(
    repository: string,
    oid: string,
    size: number,
  ): Promise<Readable> {
    if (!/^[0-9a-f]{64}$/.test(oid) || !Number.isSafeInteger(size) || size < 0)
      throw new Error('Invalid LFS object')
    const remote = await this.remote(repository)
    if (remote.lfs == null)
      throw new Error(
        'This GitHub connection cannot fetch LFS objects; use a token or GitHub App',
      )
    const response = await fetch(`${remote.lfs.url}/objects/batch`, {
      method: 'POST',
      headers: {
        ...remote.lfs.headers,
        Accept: 'application/vnd.git-lfs+json',
        'Content-Type': 'application/vnd.git-lfs+json',
      },
      body: JSON.stringify({
        operation: 'download',
        transfers: ['basic'],
        objects: [{ oid, size }],
      }),
    })
    if (!response.ok)
      throw new Error(`LFS batch request failed with ${response.status}`)
    const batch = (await response.json()) as {
      objects?: Array<{
        oid: string
        error?: { message?: string }
        actions?: {
          download?: { href: string; header?: Record<string, string> }
        }
      }>
    }
    const object = batch.objects?.find((entry) => entry.oid === oid)
    const download = object?.actions?.download
    if (download == null)
      throw new Error(object?.error?.message ?? 'LFS object unavailable')
    const body = await fetch(download.href, { headers: download.header ?? {} })
    if (!body.ok || body.body == null)
      throw new Error(`LFS download failed with ${body.status}`)
    return Readable.fromWeb(body.body as never)
  }
}
