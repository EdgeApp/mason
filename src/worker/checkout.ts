import { existsSync, lstatSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { baseEnvironment } from '../builder/config.js'
import { GitRefused, stoppableGit } from '../stoppableGit.js'
import {
  answers,
  brokenFiles,
  brokenObjects,
  damagedName,
  filled,
  hasCommit,
  hasRefspec,
  indexIsNew,
  linkedDir,
  linkedDirs,
  linkWorkTree,
  LOOK_MS,
  putOffRepack,
  reconnect,
  removeBrokenTimes,
  repackIsPutOff,
  repackLimit,
  type Look,
  remake,
  removeLeftLocks,
  restoreIndex,
  setOrigin,
  submoduleDirs,
  submoduleSource,
} from './checkoutDamage.js'
import { canonical, type GitBridge, type Ticket } from './gitProxy.js'

/**
 * The environment of a worker's own git commands: no SSH agent, and no
 * system or user configuration, so no credential helper or URL rewrite
 * applies — the source can only come from the master.
 */
export function checkoutEnvironment(): NodeJS.ProcessEnv {
  const env = baseEnvironment()
  delete env.SSH_AUTH_SOCK
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Mason',
    GIT_AUTHOR_EMAIL: 'mason@localhost',
    GIT_COMMITTER_NAME: 'Mason',
    GIT_COMMITTER_EMAIL: 'mason@localhost',
  }
}

export interface CheckoutOptions {
  dir: string
  repository: string
  commit: string
  /** Other repositories the project lists, for submodules. */
  repositories: string[]
  depth?: number
  submodules: boolean
  lfs: boolean
  /** `clean` resets to the pinned commit and removes untracked files; `reuse` keeps them. */
  mode: 'clean' | 'reuse'
  bridge: GitBridge
  ticket: Ticket
  log: (text: string) => void
  /** Stops the checkout's git commands: the stage cancelled, or out of time. */
  signal?: AbortSignal
  /** Where the worker keeps which gits run, to stop those a dead worker left. */
  records?: string
  /** Since when nothing but this checkout uses `dir`: an older lock there is a dead git's. By default since it began. */
  since?: number
  /** How long it may look for damage; for tests. */
  lookMs?: number
}

/** Adds git configuration to an environment, in `GIT_CONFIG_COUNT` variables. */
function configured(
  env: NodeJS.ProcessEnv,
  settings: string[][],
): NodeJS.ProcessEnv {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0)
  return {
    ...env,
    GIT_CONFIG_COUNT: String(count + settings.length),
    ...Object.fromEntries(
      settings.flatMap(([key, value], i) => [
        [`GIT_CONFIG_KEY_${count + i}`, key],
        [`GIT_CONFIG_VALUE_${count + i}`, value],
      ]),
    ),
  }
}

/**
 * What Mason sets for every git of a checkout.
 * git repacks only when `tidy` asks, not in the background, where it would
 * change the git directory under whatever comes next. It leaves large packs
 * alone, so that a repack takes seconds.
 * git waits until the objects and the index it writes are on the disk, the
 * loose objects of one command together. By default a power cut some seconds
 * after a fetch empties them. Refs are left out: each would wait by itself.
 */
const SETTINGS = [
  // The default since git 2.41: what nothing reaches stays in one pack, not in a file each.
  ['gc.cruftPacks', 'true'],
  ['maintenance.auto', 'false'],
  ['gc.autoDetach', 'false'],
  ['maintenance.autoDetach', 'false'],
  ['gc.bigPackThreshold', '256m'],
  ['core.fsync', 'objects,derived-metadata,index'],
  ['core.fsyncMethod', 'batch'],
]

const CUT_SHORT = 'an earlier repair was cut short'

/** Whether git ended by itself and refused: not killed, not stopped, not missing. */
const refused = (error: unknown): boolean => error instanceof GitRefused

/**
 * Checks out the pinned commit from the master's mirror. Only the commands
 * run here get the bridge configuration; the checkout's own config never
 * allows `ext::`, so a later plain `git fetch` refuses it.
 *
 * When git refuses and its own state in the checkout is damaged (a power cut
 * leaves files empty), that git directory is made afresh and fetched again,
 * once. Untracked files stay. Nothing else costs a checkout its git
 * directory, and nothing does while the master does not answer.
 */
export async function checkout(options: CheckoutOptions): Promise<void> {
  const { dir } = options
  const gitDir = path.join(dir, '.git')
  const origin = canonical(options.repository)
  // A work tree that `git worktree add` made at this place. Its repository is
  // another's too, so nothing there is repaired and no lock removed.
  const linked = statSync(gitDir, { throwIfNoEntry: false })?.isFile() === true
  const since = options.since ?? Date.now()
  options.signal?.throwIfAborted()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const issued = options.bridge.issue(options.ticket)
  const bridged = {
    ...checkoutEnvironment(),
    ...configured(
      options.bridge.environment(
        issued.id,
        [options.repository, ...options.repositories],
        options.lfs ? options.repository : undefined,
      ),
      SETTINGS,
    ),
    // Some of what git says is matched. A filter keeps the node's locale.
    LANGUAGE: 'en',
    // Never a parent directory's repository, when this one cannot be read.
    GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(dir)),
  }
  const pointers = { ...bridged, GIT_LFS_SKIP_SMUDGE: '1' }
  const look: Look = {
    env: bridged,
    signal: options.signal,
    records: options.records,
    left: options.lookMs ?? LOOK_MS,
  }
  /** What the last git wrote beside its output. */
  let said = ''
  const git = async (
    args: string[],
    env: NodeJS.ProcessEnv = bridged,
    cwd = dir,
    timeout = 60 * 60 * 1000,
  ): Promise<string> => {
    try {
      const { stdout, stderr } = await stoppableGit(args, {
        cwd,
        env,
        timeout,
        signal: options.signal,
        records: options.records,
      })
      // git-lfs says so and goes on, with pointers in place of the files.
      if (/^Scanner error/m.test(stderr)) throw new GitRefused(args, 0, stderr)
      if (stderr.trim() !== '') options.log(stderr)
      said = stderr
      return stdout.trim()
    } catch (error) {
      // What git said is the reason; the error's message is only the command.
      const why = String((error as { stderr?: unknown }).stderr ?? '').trim()
      if (why !== '') options.log(why + '\n')
      throw error
    }
  }
  const depth = options.depth == null ? [] : [`--depth=${options.depth}`]
  // A local ref lets the next fetch offer these objects, so only new ones transfer.
  const fetch = async (
    commit: string,
    cwd = dir,
    deep = depth,
  ): Promise<void> => {
    await git(
      [
        'fetch',
        '--quiet',
        '--no-tags',
        // `git submodule update` fetches what the submodules need.
        '--no-recurse-submodules',
        ...deep,
        'origin',
        `+${commit}:refs/mason/checkout`,
      ],
      bridged,
      cwd,
    )
  }
  /** Makes a git directory afresh and says so. */
  const afresh = async (
    what: string,
    damage: string,
    own: string,
    to?: { workTree: string; origin: string },
  ): Promise<void> => {
    options.log(
      `${what} is damaged (${damage}); fetching it afresh from the master\n`,
    )
    const { index, left } = await remake(own, look, to)
    if (left != null)
      options.log(`Part of what was damaged could not be deleted: ${left}\n`)
    if (!index && options.mode === 'reuse')
      options.log(
        'Its list of tracked files is lost: files the new commit no longer has stay in the workspace\n',
      )
  }
  let saidUnfinished = false
  /** Says why a look that found nothing does not mean that nothing is damaged. */
  const unfinished = (answered: boolean): void => {
    if (
      saidUnfinished ||
      (answered && look.left >= 10 && look.unfinished == null)
    )
      return
    saidUnfinished = true
    options.log(
      !answered
        ? 'The master did not answer, so nothing was looked at or thrown away\n'
        : look.left < 10
          ? 'The time to look for damage was over before everything was read\n'
          : `git could not finish looking for damage: ${look.unfinished}\n`,
    )
  }
  const submoduleName = (own: string): string =>
    `The submodule ${path.relative(path.join(gitDir, 'modules'), own)}`
  /** Whether a submodule can be fetched again. Until then nothing of it is deleted. */
  const canRefill = async (own: string, damage: string): Promise<boolean> => {
    const asking = { ...look, left: LOOK_MS }
    const url = await submoduleSource(own, asking)
    if (url != null && (await answers(asking, url))) return true
    options.signal?.throwIfAborted()
    options.log(
      `${submoduleName(own)} stays as it is (${damage}): its source does not answer\n`,
    )
    return false
  }
  const unlocked = async (own: string): Promise<boolean> => {
    const locks = await removeLeftLocks(own, since)
    if (locks.length > 0)
      options.log(`Removed what a stopped git left: ${locks.join(', ')}\n`)
    return locks.length > 0
  }

  const source = async (): Promise<void> => {
    if (!existsSync(gitDir)) {
      await git(['init', '--quiet'])
      await git(['remote', 'add', 'origin', origin])
    } else {
      // Not `remote set-url`, which refuses when a stopped worker or a stage left no origin.
      await git(['config', '--replace-all', 'remote.origin.url', origin])
      if (!linked && !(await hasRefspec(gitDir)))
        await setOrigin(gitDir, origin, look)
    }
    // Repository hooks never run on a worker.
    await git(['config', 'core.hooksPath', '/dev/null'])
    options.log(`Fetching ${options.commit} from the master\n`)
    await fetch(options.commit)
    await restoreIndex(gitDir)
    await git(
      ['checkout', '--quiet', '--force', '--detach', options.commit],
      pointers,
    )
    if (options.mode === 'clean') await git(['clean', '-ffdxq'])
  }

  /** Whether something was made afresh, now or by a run that was stopped: then the submodules are gone through one by one. */
  let unsure = false
  const submodules = async (): Promise<void> => {
    if (!options.submodules || !existsSync(path.join(dir, '.gitmodules')))
      return
    options.log('Fetching submodules from the master\n')
    if (unsure) {
      await healSubmodules(dir, gitDir)
      // One the commit no longer has is filled when a commit has it again.
      for (const own of (await submoduleDirs(gitDir)).all) await filled(own)
    }
    await git(
      ['submodule', 'update', '--init', '--recursive', '--force', ...depth],
      // Each submodule's index would wait for the disk by itself, at every
      // checkout. A broken one is found and healed.
      configured(pointers, [['core.fsync', 'objects,derived-metadata']]),
    )
    if (options.mode === 'clean')
      await git(['submodule', 'foreach', '--recursive', 'git clean -ffdxq'])
  }
  /**
   * Puts right the submodules of the repository checked out at `top`, whose
   * git directory is `parent`, and theirs, from the top down. Answers whether
   * it changed any.
   */
  const healSubmodules = async (
    top: string,
    parent: string,
  ): Promise<boolean> => {
    if (!existsSync(path.join(top, '.gitmodules'))) return false
    /** git answers so when the config has no such key. */
    const none = (error: unknown): string => {
      if (error instanceof GitRefused && error.code === 1) return ''
      throw error
    }
    const inTop = async (...args: string[]): Promise<string> =>
      await git(args, pointers, top)
    // A parent made afresh has forgotten where its submodules come from.
    await inTop('submodule', '--quiet', 'init')
    const paths = await inTop(
      'config',
      '-z',
      '--file',
      '.gitmodules',
      '--get-regexp',
      '^submodule\\..*\\.path$',
    ).catch(none)
    // Of two entries for one path git takes the last.
    const names = new Map(
      paths
        .split('\0')
        .filter(Boolean)
        .map((entry) => {
          const [key, below] = entry.split('\n') as [string, string]
          return [below, key.slice('submodule.'.length, -'.path'.length)]
        }),
    )
    let healed = false
    for (const [below, name] of names) {
      // git ignores such a name: it would lead out of `modules`.
      if (name.split('/').includes('..')) continue
      const listed = await inTop('ls-files', '--stage', '--', below)
      const commit = /^160000 ([0-9a-f]+) /.exec(listed)?.[1]
      if (commit == null) continue
      const workTree = path.join(top, below)
      const named = path.join(parent, 'modules', name)
      const link = path.join(workTree, '.git')
      const url = await inTop('config', `submodule.${name}.url`).catch(none)
      if (url === '') continue
      const found = lstatSync(link, { throwIfNoEntry: false })
      if (found?.isDirectory() === true) {
        // A repository of its own in there, as git takes it: nothing to heal from.
        await inTop('submodule', 'update', '--force', ...depth, '--', below)
        if (await healSubmodules(workTree, link)) healed = true
        continue
      }
      const own = existsSync(named)
        ? named
        : ((await linkedDir(workTree, look)) ?? named)
      const what = `The submodule ${below}`
      const update = async (): Promise<void> => {
        await inTop('submodule', 'update', '--force', ...depth, '--', below)
      }
      /** Fetches into a git directory made afresh. `git submodule update` takes none without a commit. */
      const refill = async (): Promise<void> => {
        await setOrigin(own, url, look)
        mkdirSync(workTree, { recursive: true })
        await linkWorkTree(workTree, own, look)
        // As `git submodule update` clones it.
        const shallow = await inTop(
          ...['config', '--file', '.gitmodules', '--type=bool'],
          ...['--get', `submodule.${name}.shallow`],
        ).catch(none)
        await fetch(
          commit,
          workTree,
          options.depth == null && shallow === 'true' ? ['--depth=1'] : depth,
        )
        await restoreIndex(own)
        await git(
          ['update-ref', '--no-deref', 'HEAD', commit],
          bridged,
          workTree,
        )
        await filled(own)
        healed = true
      }
      if (existsSync(damagedName(own))) {
        if (!(await answers({ ...look, left: LOOK_MS }, url))) {
          options.signal?.throwIfAborted()
          throw new Error(
            `The source of the submodule ${below} does not answer; its earlier repair goes on when it does`,
          )
        }
        await afresh(what, CUT_SHORT, own)
      } else if (!existsSync(own) && found != null)
        await afresh(what, 'its git directory is gone', own)
      const whole = existsSync(own) && (await hasCommit(own, look))
      if (whole) {
        await filled(own)
        if (await reconnect(workTree, own, url, look)) {
          options.log(
            `Corrected the .git file or the config of the submodule ${below}\n`,
          )
          healed = true
        }
      }
      try {
        if (!whole && existsSync(own)) await refill()
        await update()
      } catch (error) {
        // One that git could not even clone has nothing to look at.
        if (!refused(error) || !existsSync(own)) throw error
        const answered = await answers(look, url)
        const damage = answered
          ? ((await brokenFiles(own, look)) ?? (await brokenObjects(own, look)))
          : undefined
        if (damage == null) {
          unfinished(answered)
          throw error
        }
        await afresh(what, damage, own)
        await refill()
        await update()
      }
      if (await healSubmodules(workTree, own)) healed = true
    }
    return healed
  }

  const lfs = async (): Promise<void> => {
    if (!options.lfs) return
    try {
      await stoppableGit(['lfs', 'version'], {
        cwd: dir,
        env: checkoutEnvironment(),
        timeout: 60 * 1000,
        signal: options.signal,
        records: options.records,
      })
    } catch (error) {
      if (!refused(error)) throw error
      throw new Error('git-lfs is not installed on this node')
    }
    options.log('Fetching LFS objects from the master\n')
    // The filters go into this checkout's own config; nothing global is touched.
    await git(['lfs', 'install', '--local', '--skip-repo', '--skip-smudge'])
    await git(['lfs', 'pull'])
  }

  /** The git directory whose repack was refused. */
  let unkempt: string | undefined
  /** Whether it is the repository behind a linked work tree, where others' gits may run. */
  let unkemptIsShared = false
  /**
   * What git otherwise does unseen after a fetch: past 50 packs or some
   * thousand loose objects, it repacks. Here a refusal counts, since it is
   * how damage shows that no other step reads.
   */
  const tidy = async (): Promise<void> => {
    const { own: mine, common } = linked
      ? await linkedDirs(gitDir)
      : { own: gitDir, common: gitDir }
    const all = options.submodules ? (await submoduleDirs(mine)).all : []
    for (const own of [common, ...all]) {
      await indexIsNew(own)
      if (await repackIsPutOff(own)) continue
      const shared = linked && own === common
      unkempt = own
      unkemptIsShared = shared
      if (!shared) await unlocked(own)
      await git(
        [
          `--git-dir=${own}`,
          `--work-tree=${path.dirname(own)}`,
          'maintenance',
          'run',
          // Newer gits would merge packs instead, in ways of their own.
          '--task=gc',
          '--auto',
          '--quiet',
        ],
        bridged,
        path.dirname(own),
        await repackLimit(own),
      )
      // As git does in the background: otherwise each checkout would repack.
      if (/too many unreachable loose objects/.test(said))
        await putOffRepack(own, 'refused', shared)
    }
  }

  const steps = [source, submodules, lfs, tidy]
  /** Puts right what is damaged after the step `failed` was refused; the step to go on from, or undefined when nothing was. */
  const heal = async (failed: number): Promise<number | undefined> => {
    if (linked) return undefined
    options.log('Looking for damage in the checkout\n')
    // Another stage may have fetched them: git looks into them at every checkout.
    const inside = (await submoduleDirs(gitDir)).all
    let locks = false
    let remade = false
    for (const own of [gitDir, ...inside]) if (await unlocked(own)) locks = true
    if (steps[failed] === tidy && unkempt != null) {
      const broken = await removeBrokenTimes(unkempt)
      if (broken.length > 0) {
        options.log(`Removed what a power cut broke: ${broken.join(', ')}\n`)
        locks = true
      }
    }
    const answered = await answers(look, origin)
    if (answered) {
      for (const own of inside) {
        const damage =
          (await brokenFiles(own, look)) ??
          (steps[failed] === tidy && unkempt === own
            ? await brokenObjects(own, look)
            : undefined)
        if (damage == null || !(await canRefill(own, damage))) continue
        await afresh(submoduleName(own), damage, own)
        remade = true
      }
      const damage =
        (await brokenFiles(gitDir, look)) ??
        // What submodules fail on is not among the checkout's own objects.
        (steps[failed] !== submodules &&
        (steps[failed] !== tidy || unkempt === gitDir)
          ? await brokenObjects(gitDir, look)
          : undefined)
      if (damage != null) {
        await afresh('The checkout', damage, gitDir, { workTree: dir, origin })
        remade = true
      }
      if (remade) {
        unsure = true
        return 0
      }
      if (steps[failed] === submodules)
        try {
          if (await healSubmodules(dir, gitDir)) return failed
        } catch (error) {
          // The first refusal is the one to report.
          options.signal?.throwIfAborted()
          if (!refused(error)) options.log(`${String(error)}\n`)
        }
    }
    unfinished(answered)
    return locks ? failed : undefined
  }
  const from = async (first: number, again: boolean): Promise<void> => {
    for (let at = first; at < steps.length; at++)
      try {
        await steps[at]!()
      } catch (error) {
        const stopped = options.signal?.aborted === true
        const next =
          again || stopped || !refused(error) ? undefined : await heal(at)
        if (next == null) {
          // The workspace is complete without it. One cut short by the
          // stage's end would be cut short again.
          if (steps[at] === tidy && unkempt != null) {
            const days = await putOffRepack(
              unkempt,
              stopped ? 'stage ended' : refused(error) ? 'refused' : 'ran out',
              unkemptIsShared,
            ).catch(() => 1)
            if (stopped) throw error
            options.log(
              `Tidying the checkout failed; trying again in ${days === 1 ? 'a day' : `${days} days`}\n`,
            )
            return
          }
          throw error
        }
        await from(next, true)
        return
      }
  }
  try {
    // Repairs that a stop cut short go on, before git looks into any. What
    // they put aside is deleted only when it can be fetched again.
    if (existsSync(damagedName(gitDir))) {
      if (!(await answers({ ...look, left: LOOK_MS }, origin))) {
        options.signal?.throwIfAborted()
        throw new Error(
          'The master does not answer; an earlier repair of the checkout goes on when it does',
        )
      }
      await afresh('The checkout', CUT_SHORT, gitDir, {
        workTree: dir,
        origin,
      })
    }
    const waiting = new Set<string>()
    for (;;) {
      const { cut, unfilled } = await submoduleDirs(gitDir)
      if (cut.length > 0 || unfilled) unsure = true
      const next = cut.filter((own) => !waiting.has(own))
      if (next.length === 0) break
      // One may hold others inside.
      for (const own of next)
        if (await canRefill(own, CUT_SHORT))
          await afresh(submoduleName(own), CUT_SHORT, own)
        else waiting.add(own)
    }
    await from(0, false)
  } finally {
    issued.revoke()
  }
}
