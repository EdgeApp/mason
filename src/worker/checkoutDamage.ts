import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createInflate } from 'node:zlib'
import { GitRefused, stoppableGit } from '../stoppableGit.js'

/** How long git may take over a few files of a git directory. */
const FILES_MS = 60 * 1000

/** How long one checkout may look for damage, all its git directories together: a fresh fetch is not much slower. */
export const LOOK_MS = 2 * 60 * 1000
/** How long the master has to answer before nothing is thrown away. */
const ANSWER_MS = 30 * 1000

/** What the looks of one checkout share. */
export interface Look {
  env: NodeJS.ProcessEnv
  signal?: AbortSignal | undefined
  /** Where the worker keeps which gits run. */
  records?: string | undefined
  /** The time left, in milliseconds; each look takes what it used. */
  left: number
  /** Why git could not finish a look: the node was short of something, or it was killed or ran out of time. */
  unfinished?: string
}

/** What git says, with exit code 128 as for damage, on a node short of memory, processes or files. */
const STARVED =
  /^(?:fatal|error): .*(?:out of memory|cannot allocate memory|mmap failed|cannot fork|unable to (?:create|start).* thread|unable to create async|too many open files|resource temporarily unavailable).*$/im

/** Runs git on a few files, outside the time for the look. */
async function git(
  look: Look,
  cwd: string,
  args: string[],
  { env = {}, timeout = FILES_MS }: { env?: object; timeout?: number } = {},
): Promise<string> {
  const { stdout } = await stoppableGit(args, {
    cwd,
    env: { ...look.env, ...env },
    timeout,
    signal: look.signal,
    records: look.records,
  }).catch((error: unknown) => {
    const refused = error instanceof GitRefused
    const why = refused ? STARVED.exec(error.stderr)?.[0] : String(error)
    if (why != null && look.signal?.aborted !== true) look.unfinished = why
    throw refused && why != null
      ? new Error(`git ${args.join(' ')} could not finish: ${why}`)
      : error
  })
  return stdout
}

/** For a git whose refusal is an answer. One that was stopped gave none. */
const whenRefused =
  <T>(answer: T) =>
  (error: unknown): T => {
    if (error instanceof GitRefused) return answer
    throw error
  }

/** Runs git in the time left; how it ended, with the first thing it said, or undefined when it did not end by itself. */
async function asked(
  look: Look,
  cwd: string,
  args: string[],
  limit = look.left,
): Promise<{ code: number; said: string; lines: string[] } | undefined> {
  const timeout = Math.floor(Math.min(limit, look.left))
  if (timeout <= 0) return undefined
  const started = performance.now()
  try {
    await git(look, cwd, args, { timeout })
    return { code: 0, said: '', lines: [] }
  } catch (error) {
    if (!(error instanceof GitRefused)) return undefined
    const lines = `${error.stderr}\n${error.stdout}`.split('\n').filter(Boolean)
    const said = lines.find((line) =>
      /^(error|fatal|missing|broken)/.test(line),
    )
    return { code: error.code, said: said ?? lines[0] ?? '', lines }
  } finally {
    look.left -= performance.now() - started
  }
}

/**
 * How git is told to look into a git directory alone. It never takes a parent
 * directory's repository for this one, and never needs the work tree: that of
 * a submodule the commit dropped is gone, and its git directory is sound.
 */
const inside = (gitDir: string): string[] => [
  `--git-dir=${gitDir}`,
  `--work-tree=${path.dirname(gitDir)}`,
]

/** Whether the master answers for a repository, so that what is thrown away can be fetched again. */
export async function answers(look: Look, url: string): Promise<boolean> {
  return (
    (await asked(look, '/', ['ls-remote', url, 'HEAD'], ANSWER_MS))?.code === 0
  )
}

/** The files under `dir`, as paths below it. */
async function filesBelow(dir: string, below = ''): Promise<string[]> {
  const entries = await readdir(path.join(dir, below), {
    withFileTypes: true,
  }).catch(() => [])
  const found: string[] = []
  for (const entry of entries) {
    const name = path.join(below, entry.name)
    if (entry.isDirectory()) found.push(...(await filesBelow(dir, name)))
    else found.push(name)
  }
  return found
}

/** The files `test` picks, asked a few at a time. */
async function picked(
  files: string[],
  test: (file: string) => Promise<boolean>,
): Promise<string[]> {
  const found: string[] = []
  for (let i = 0; i < files.length; i += 32) {
    const some = files.slice(i, i + 32)
    const answers = await Promise.all(some.map(test))
    found.push(...some.filter((_, k) => answers[k]))
  }
  return found
}

const looseObject = /^[0-9a-f]{2}\/[0-9a-f]{38}$/

/** Not a ref: no part of a ref's name starts with a dot. Finder leaves `.DS_Store`. */
const isStray = (file: string): boolean => /(?:^|\/)\./.test(file)

/** The files of a git directory that git writes whole and never leaves empty, and that are. */
async function emptyFiles(gitDir: string): Promise<string[]> {
  const refs = await filesBelow(path.join(gitDir, 'refs'))
  const objects = await filesBelow(path.join(gitDir, 'objects'))
  return await picked(
    [
      ...['HEAD', 'config', 'index', 'packed-refs', 'shallow'],
      ...refs
        .filter((file) => !file.endsWith('.lock') && !isStray(file))
        .map((file) => path.join('refs', file)),
      ...objects
        .filter(
          (file) =>
            looseObject.test(file) ||
            /^pack\/pack-.*\.(?:pack|idx)$/.test(file),
        )
        .map((file) => path.join('objects', file)),
    ],
    async (file) =>
      await lstat(path.join(gitDir, file)).then(
        (found) => found.isFile() && found.size === 0,
        () => false,
      ),
  )
}

/** For a git whose failure of another kind is no answer either. Only the stage's stop ends what asked. */
const whenUntold =
  <T, U>(refused: T, untold: U, look: Look) =>
  (error: unknown): T | U => {
    look.signal?.throwIfAborted()
    return error instanceof GitRefused ? refused : untold
  }

/** Ends a read when the stage stops or the time is over, also in the middle of a file. */
const until = (look: Look, ms: number): AbortSignal =>
  AbortSignal.any([
    AbortSignal.timeout(Math.max(0, Math.floor(ms))),
    ...(look.signal == null ? [] : [look.signal]),
  ])

/**
 * Whether an index is whole: its last bytes are the hash of the rest, or
 * zeros, which git writes when told to write no hash, and git can read it
 * and the shared index it may name, in the sound git directory `reader`.
 * When git could not tell, a right hash is enough; without one it is undefined.
 */
async function indexIsWhole(
  file: string,
  reader: string,
  look: Look,
  timeout = FILES_MS,
): Promise<boolean | undefined> {
  const size = await lstat(file).then(
    (found) => found.size,
    () => 0,
  )
  if (size < 32) return false
  const hash = createHash('sha1')
  try {
    const signal = until(look, timeout)
    await pipeline(createReadStream(file, { end: size - 21 }), hash, { signal })
  } catch {
    look.signal?.throwIfAborted()
    return undefined
  }
  const last: Buffer[] = []
  for await (const chunk of createReadStream(file, { start: size - 20 }))
    last.push(chunk as Buffer)
  const written = Buffer.concat(last)
  const hashed = written.some((byte) => byte !== 0)
  if (hashed && !hash.digest().equals(written)) return false
  const untold = hashed ? true : undefined
  if (timeout < 1) return untold
  return await git(
    look,
    path.dirname(reader),
    [...inside(reader), 'ls-files', '--', 'mason-lists-none'],
    { env: { GIT_INDEX_FILE: file }, timeout },
  ).then(() => true, whenUntold(false, untold, look))
}

/** What is damaged among the few files git keeps beside its objects, or which file is empty. It takes milliseconds. */
export async function brokenFiles(
  gitDir: string,
  look: Look,
): Promise<string | undefined> {
  const empty = await emptyFiles(gitDir)
  if (empty.length > 0)
    return empty.length === 1
      ? `${empty[0]} is empty`
      : `${empty.length} files are empty, ${empty[0]} among them`
  for (const args of [
    ['rev-parse', '--git-dir'],
    ['for-each-ref', '--count=1'],
  ]) {
    const answer = await asked(look, path.dirname(gitDir), [
      ...inside(gitDir),
      ...args,
    ])
    if (answer?.code === 128)
      return `git cannot read it as a repository: ${answer.said}`
  }
  const index = path.join(gitDir, 'index')
  if (existsSync(index)) {
    const started = performance.now()
    const limit = Math.floor(Math.min(FILES_MS, look.left))
    const whole = await indexIsWhole(index, gitDir, look, limit)
    look.left -= performance.now() - started
    if (whole === false) return 'its index is broken'
  }
  const shallow = path.join(gitDir, 'shallow')
  if (
    existsSync(shallow) &&
    !/^(?:[0-9a-f]{40}\n)+$/.test(await readFile(shallow, 'utf8'))
  )
    return 'its list of shallow commits is broken'
  return undefined
}

/** Whether a loose object is whole: it unpacks to the bytes its name is the hash of. */
async function objectIsWhole(
  objects: string,
  file: string,
  signal: AbortSignal,
): Promise<boolean> {
  const hash = createHash('sha1')
  try {
    await pipeline(
      createReadStream(path.join(objects, file)),
      createInflate(),
      hash,
      { signal },
    )
  } catch (error) {
    // Only what the file holds counts, not a file gone, one that cannot be opened or a read that was ended.
    return !String((error as { code?: unknown }).code).startsWith('Z_')
  }
  return hash.digest('hex') === file.replace(path.sep, '')
}

/** The last read of a whole git directory in this process, done or not. */
let reading: Promise<unknown> = Promise.resolve()

/**
 * What is damaged among the objects, or undefined when nothing is or when
 * the time left did not suffice to tell. A worker reads one git directory at
 * a time: a full disk or a damaged mirror refuses every checkout at once.
 * The wait comes out of the time left.
 */
export async function brokenObjects(
  gitDir: string,
  look: Look,
): Promise<string | undefined> {
  // The wait below ends at a stop, not when one came before it.
  if (look.signal?.aborted === true) return undefined
  const started = performance.now()
  const before = reading
  const read = (async (): Promise<string | undefined> => {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, look.left), 'late')
      look.signal?.addEventListener('abort', () => resolve('late'), {
        once: true,
      })
    })
    const turn = await Promise.race([before, late])
    clearTimeout(timer)
    look.left -= performance.now() - started
    if (turn === 'late' || look.signal?.aborted === true) return undefined
    return await readObjects(gitDir, look)
  })()
  // One that gave up waiting does not let the next go before the one it waited for.
  reading = Promise.allSettled([before, read]).then(() => undefined)
  return await read
}

/**
 * The commits `git fsck` starts from, named only where it would take a sound
 * directory for a damaged one by itself: a symbolic ref names a ref that is
 * gone, as a `git fetch --prune` leaves `origin/HEAD`, or the index is still
 * the one of before a repair, whose objects were not fetched.
 */
async function namedHeads(gitDir: string, look: Look): Promise<string[]> {
  const run = async (...args: string[]): Promise<string | undefined> =>
    await git(look, path.dirname(gitDir), [...inside(gitDir), ...args]).catch(
      whenRefused(undefined),
    )
  const refs = path.join(gitDir, 'refs')
  const dangling = await picked(await filesBelow(refs), async (file) => {
    const text = await readFile(path.join(refs, file), 'utf8').catch(() => '')
    const target = /^ref: (.+)\n?$/.exec(text)?.[1]
    return (
      target != null &&
      !existsSync(path.join(gitDir, target)) &&
      (await run('show-ref', target)) == null
    )
  })
  if (dangling.length === 0 && !existsSync(olderIndexMark(gitDir))) return []
  const listed = (await run('for-each-ref', '--format=%(objectname)')) ?? ''
  const head = (await run('rev-parse', '--quiet', '--verify', 'HEAD')) ?? ''
  return [...new Set(`${listed}${head}`.split('\n').filter(Boolean))]
}

async function readObjects(
  gitDir: string,
  look: Look,
): Promise<string | undefined> {
  const objects = path.join(gitDir, 'objects')
  const loose = (await filesBelow(objects)).filter((file) =>
    looseObject.test(file),
  )
  const started = performance.now()
  const over = (): boolean =>
    look.signal?.aborted === true || performance.now() - started > look.left
  const signal = until(look, look.left)
  const broken = await picked(
    loose,
    async (file) => !over() && !(await objectIsWhole(objects, file, signal)),
  )
  const stopped = over()
  look.left -= performance.now() - started
  if (broken.length > 0)
    return `${broken.length === 1 ? 'an object is' : `${broken.length} objects are`} corrupt, ${broken[0]!.replace(path.sep, '')}${broken.length === 1 ? '' : ' among them'}`
  if (stopped) return undefined
  const heads = await namedHeads(gitDir, look).catch(() =>
    look.signal?.throwIfAborted(),
  )
  // Without them a sound directory may look damaged.
  if (heads == null) return undefined
  for (const args of [['--connectivity-only'], []]) {
    const answer = await asked(look, path.dirname(gitDir), [
      ...inside(gitDir),
      // git goes on without a commit graph it cannot use, and a sound one may name commits since pruned.
      '-c',
      'core.commitGraph=false',
      'fsck',
      '--no-dangling',
      '--no-progress',
      ...args,
      ...heads,
    ])
    if (answer == null || answer.code > 128) return undefined
    // 1 alone is an object with an odd header, which sound histories have. 128 is a git that met something it could not read.
    // For a commit it was given by name the exit code is only 1.
    const missing = answer.lines.find((line) =>
      /^error: [0-9a-f]{40}: object missing$/.test(line),
    )
    if (missing != null)
      return `git fsck finds objects missing or corrupt: ${missing}`
    // Newer gits answer 8 for a file beside the refs that is none.
    const stray =
      (answer.code & ~1) === 8 &&
      answer.lines
        .filter((line) => line.startsWith('error: '))
        .every((line) => line.includes(': badRefName'))
    if ((answer.code & ~1) !== 0 && !stray)
      return `git fsck finds objects missing or corrupt: ${answer.said}`
  }
  return undefined
}

/**
 * Removes the locks older than `before` that a killed git left. They stop a
 * checkout or fail its repack; with `maintenance.lock` git skips every repack
 * without a word. The caller holds the workspace, so nothing alive owns them.
 */
export async function removeLeftLocks(
  gitDir: string,
  before: number,
): Promise<string[]> {
  const below = async (dir: string): Promise<string[]> =>
    (await filesBelow(path.join(gitDir, dir)))
      .filter((file) => file.endsWith('.lock'))
      .map((file) => path.join(dir, file))
  const files = [
    'index.lock',
    'HEAD.lock',
    'config.lock',
    'packed-refs.lock',
    'packed-refs.new',
    'shallow.lock',
    'gc.pid.lock',
    'objects/maintenance.lock',
    'objects/info/commit-graph.lock',
    'objects/info/commit-graphs/commit-graph-chain.lock',
    'objects/pack/multi-pack-index.lock',
    ...(await below('refs')),
    ...(await below('logs')),
  ]
  const left = await picked(files, async (file) =>
    lstat(path.join(gitDir, file)).then(
      (found) => found.mtimeMs < before,
      () => false,
    ),
  )
  for (const file of left) await rm(path.join(gitDir, file), { force: true })
  return left
}

/**
 * Removes the lists of times that a power cut broke. Every repack fails on
 * one; without it its pack of unreachable objects is a pack like the others.
 */
export async function removeBrokenTimes(gitDir: string): Promise<string[]> {
  const packs = path.join(gitDir, 'objects', 'pack')
  const broken: string[] = []
  for (const name of await readdir(packs).catch(() => [])) {
    if (!name.endsWith('.mtimes')) continue
    const file = path.join(packs, name)
    if ((await readFile(file)).toString('latin1', 0, 4) === 'MTME') continue
    await rm(file, { force: true })
    broken.push(name)
  }
  return broken
}

/** In a git directory whose repack failed for no damage: how long the next one may take, and in how many days it may start. */
const putOffMark = (gitDir: string): string =>
  path.join(gitDir, 'mason-repack-failed')
/** How long a repack may take: large packs are left out, up to 50 of them, so it takes seconds. */
const REPACK_MS = 60 * 1000
const LONGEST_REPACK_MS = 10 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
/** The packs that gather meanwhile cost a checkout next to nothing. */
const LONG_PUT_OFF_DAYS = 14

async function putOff(
  gitDir: string,
): Promise<{ limit: number; days: number }> {
  const kept = await readFile(putOffMark(gitDir), 'utf8').catch(() => '')
  const [limit, days] = kept.split(' ').map(Number)
  return { limit: limit || REPACK_MS, days: days || 1 }
}

/** Whether a repack failed here a short time ago. */
export async function repackIsPutOff(gitDir: string): Promise<boolean> {
  const { days } = await putOff(gitDir)
  return await lstat(putOffMark(gitDir)).then(
    (mark) => Date.now() - mark.mtimeMs < days * DAY_MS,
    () => false,
  )
}

/** How long the next repack here may take. */
export async function repackLimit(gitDir: string): Promise<number> {
  return (await putOff(gitDir)).limit
}

/**
 * Puts a failed repack off, and removes the packs it did not finish. It goes
 * on after a day. One that ran out of time starts from nothing, so it gets
 * twice as long then. After the longest time, or when the stage ended first,
 * as it would again, it goes on after two weeks. Answers in how many days.
 * In a repository that is `shared` another git may be writing one less than a day old.
 */
export async function putOffRepack(
  gitDir: string,
  why: 'refused' | 'ran out' | 'stage ended',
  shared: boolean,
): Promise<number> {
  const { limit } = await putOff(gitDir)
  const days =
    why === 'stage ended' || (why === 'ran out' && limit >= LONGEST_REPACK_MS)
      ? LONG_PUT_OFF_DAYS
      : 1
  const next = why === 'ran out' ? limit * 2 : limit
  const packs = path.join(gitDir, 'objects', 'pack')
  const live = shared ? Date.now() - DAY_MS : Infinity
  const unfinished = (await readdir(packs).catch(() => [])).filter((name) =>
    /^(tmp_|\.tmp-)/.test(name),
  )
  for (const name of unfinished) {
    const file = path.join(packs, name)
    const written = await lstat(file).then(
      (found) => found.mtimeMs,
      () => 0,
    )
    if (written < live) await rm(file, { force: true })
  }
  await rm(putOffMark(gitDir), { force: true })
  await writeFile(
    putOffMark(gitDir),
    `${Math.min(next, LONGEST_REPACK_MS)} ${days}`,
  )
  return days
}

/** What is behind a `.git` file that `git worktree add` leaves: the work tree's own directory, with its submodules, and the repository's. */
export async function linkedDirs(
  link: string,
): Promise<{ own: string; common: string }> {
  const text = await readFile(link, 'utf8')
  const own = path.resolve(
    path.dirname(link),
    text.replace(/^gitdir: |\n$/g, ''),
  )
  const common = await readFile(path.join(own, 'commondir'), 'utf8').catch(
    () => '.',
  )
  return { own, common: path.resolve(own, common.trim()) }
}

/** Whether a git directory has a commit checked out: a remade one has none until it is fetched. */
export async function hasCommit(gitDir: string, look: Look): Promise<boolean> {
  return await git(look, path.dirname(gitDir), [
    ...inside(gitDir),
    'rev-parse',
    '--quiet',
    '--verify',
    'HEAD',
  ]).then(
    () => true,
    (error: unknown) => {
      if (error instanceof GitRefused) return error.code !== 1
      throw error
    },
  )
}

/** Where a git directory is while it is being made afresh. No submodule has such a name. */
const ASIDE = '.mason-damaged'
/** A submodule may have any name git's config can hold, which is any without a line break. */
const SUBMODULE_ASIDE = `\n${ASIDE}`
export const damagedName = (gitDir: string): string =>
  gitDir +
  (gitDir.includes(path.join('.git', 'modules', path.sep))
    ? SUBMODULE_ASIDE
    : ASIDE)
/** The index a remade git directory puts in use once its commit is fetched: until then it names objects that are not there. */
const keptIndex = (gitDir: string): string => path.join(gitDir, 'mason-index')

/** In a submodule's git directory made afresh until its commit is fetched. */
const unfilledMark = (gitDir: string): string =>
  path.join(gitDir, 'mason-unfilled')

/** Says that a git directory made afresh has its commit. */
export async function filled(gitDir: string): Promise<void> {
  await rm(unfilledMark(gitDir), { force: true })
}

/** In a git directory whose index is the one of before a remake. */
const olderIndexMark = (gitDir: string): string =>
  path.join(gitDir, 'mason-older-index')

/** Puts the index of before a remake in use, until the next checkout writes its own. */
export async function restoreIndex(gitDir: string): Promise<void> {
  if (!existsSync(keptIndex(gitDir))) return
  await writeFile(olderIndexMark(gitDir), '')
  await rename(keptIndex(gitDir), path.join(gitDir, 'index'))
}

/** Says that a checkout has written the index. */
export async function indexIsNew(gitDir: string): Promise<void> {
  await rm(olderIndexMark(gitDir), { force: true })
}

/**
 * The git directory that a submodule's `.git` file names, if it is one and
 * is this work tree's: under a new name a submodule keeps its old directory.
 */
export async function linkedDir(
  workTree: string,
  look: Look,
): Promise<string | undefined> {
  const link = await readFile(path.join(workTree, '.git'), 'utf8').catch(
    () => '',
  )
  const named = /^gitdir: (.+)\n$/.exec(link)?.[1]
  if (named == null) return undefined
  const gitDir = path.resolve(workTree, named)
  if (!existsSync(path.join(gitDir, 'HEAD'))) return undefined
  const place = await configured(gitDir, 'core.worktree', look)
  return place == null || path.resolve(gitDir, place) === workTree
    ? gitDir
    : undefined
}

/** Its config as a file, for a git started elsewhere: with a wrong `core.worktree` in it git does nothing else. */
const configOf = (gitDir: string): string[] => [
  'config',
  '--file',
  path.join(gitDir, 'config'),
]

async function configured(
  gitDir: string,
  key: string,
  look: Look,
): Promise<string | undefined> {
  return await git(look, '/', [...configOf(gitDir), '--get', key])
    .then((value) => value.replace(/\n$/, ''))
    .catch(whenRefused(undefined))
}

/** Whether a git directory's config says what `git fetch origin` updates. */
export async function hasRefspec(gitDir: string): Promise<boolean> {
  const config = await readFile(path.join(gitDir, 'config'), 'utf8').catch(
    () => '',
  )
  return /^\[remote "origin"\][^[]*^\s*fetch\s*=/m.test(config)
}

/** Says where a git directory made afresh fetches from. */
export async function setOrigin(
  gitDir: string,
  origin: string,
  look: Look,
): Promise<void> {
  for (const [key, value] of [
    ['remote.origin.url', origin],
    ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
  ])
    await git(look, '/', [...configOf(gitDir), '--replace-all', key!, value!])
}

/**
 * Removes the LFS objects that are not the bytes their names are the hash
 * of: git-lfs uses one of the right size unread. What the time left does not
 * suffice to read goes too, and is fetched again.
 */
async function cleanStore(objects: string, look: Look): Promise<void> {
  const started = performance.now()
  const signal = until(look, look.left)
  for (const file of await filesBelow(objects)) {
    const whole = async (): Promise<boolean> => {
      if (signal.aborted) return false
      const hash = createHash('sha256')
      await pipeline(createReadStream(path.join(objects, file)), hash, {
        signal,
      })
      return hash.digest('hex') === path.basename(file)
    }
    const sound = await whole().catch(() => false)
    look.signal?.throwIfAborted()
    if (!sound)
      await rm(path.join(objects, file), { force: true }).catch(() => undefined)
  }
  look.left -= performance.now() - started
}

/**
 * Makes a git directory afresh, with no objects, in place of a damaged one.
 * The old index stays when it is whole (else one is read from the old HEAD),
 * so the next checkout knows which files of the work tree were tracked: it
 * removes the ones the new commit lacks and leaves untracked files alone.
 * Submodules' git directories and the sound part of the LFS store stay too.
 * The rest is deleted, which frees its space before anything is fetched.
 * Called again after a stop part way, it goes on. Without `to`, for a
 * submodule whose place is not known yet, it is only put out of use.
 * Answers whether an index could be had, and what could not be deleted.
 */
export async function remake(
  gitDir: string,
  look: Look,
  to?: { workTree: string; origin: string },
): Promise<{ index: boolean; left?: string }> {
  const old = damagedName(gitDir)
  if (!existsSync(old) && existsSync(gitDir)) await rename(gitDir, old)
  await mkdir(gitDir, { recursive: true, mode: 0o700 })
  // A repair that a power cut ended may have left these empty, and then git
  // does nothing here. `git init` writes them again.
  for (const name of ['HEAD', 'config'])
    await rm(path.join(gitDir, name), { force: true })
  // A git stopped part way leaves its own.
  await removeLeftLocks(gitDir, Infinity)
  await removeLeftLocks(old, Infinity)
  const own = { env: { GIT_DIR: gitDir } }
  await git(look, gitDir, ['init', '--quiet'], own)
  // A submodule's directory, by its name, would be a bare one.
  await git(look, gitDir, ['config', 'core.bare', 'false'], own)
  if (to != null) await setOrigin(gitDir, to.origin, look)
  /** What a split index is read with. */
  const moveShared = async (): Promise<void> => {
    for (const name of await readdir(old).catch(() => []))
      if (name.startsWith('sharedindex.'))
        await rename(path.join(old, name), path.join(gitDir, name))
  }
  await moveShared()
  // Damaged again before its commit was fetched: the index still waits there.
  if (
    !existsSync(keptIndex(gitDir)) &&
    (await indexIsWhole(keptIndex(old), gitDir, look)) === true
  )
    await rename(keptIndex(old), keptIndex(gitDir))
  const index = path.join(old, 'index')
  if (!existsSync(keptIndex(gitDir)) && existsSync(old)) {
    if ((await indexIsWhole(index, gitDir, look)) !== true) {
      await rm(index, { force: true })
      await git(look, gitDir, ['read-tree', 'HEAD'], {
        env: { GIT_DIR: old },
      }).catch(whenUntold('', '', look))
      // Without the files' times every one of them would be written again,
      // which is what happens when there are too many to read in a minute.
      if (existsSync(index) && to != null)
        await git(look, to.workTree, ['update-index', '-q', '--refresh'], {
          env: { GIT_DIR: old, GIT_WORK_TREE: to.workTree },
        }).catch(whenUntold('', '', look))
      await moveShared()
    }
    if ((await indexIsWhole(index, gitDir, look)) === true)
      await rename(index, keptIndex(gitDir))
  }
  await cleanStore(path.join(old, 'lfs', 'objects'), look)
  for (const name of ['modules', 'lfs'])
    if (
      existsSync(path.join(old, name)) &&
      !existsSync(path.join(gitDir, name))
    )
      await rename(path.join(old, name), path.join(gitDir, name))
  if (to == null) await writeFile(unfilledMark(gitDir), '')
  look.signal?.throwIfAborted()
  const answer = { index: existsSync(keptIndex(gitDir)) }
  try {
    await rm(old, { recursive: true, force: true })
  } catch {
    // A stage left files there that are not the worker's to delete. They are
    // out of the way inside the new one, which is ready.
    const left = path.join(gitDir, `mason-left-${Date.now()}`)
    await rename(old, left)
    return { ...answer, left }
  }
  return answer
}

/**
 * The git directories of a repository's submodules, theirs included, and
 * those of them whose repair was cut short: what was damaged still lies
 * beside them (`cut`), or they have no commit yet (`unfilled`).
 */
/** Where a submodule's git directory comes from: its parent's config says it, else its own. */
export async function submoduleSource(
  own: string,
  look: Look,
): Promise<string | undefined> {
  const read = async (file: string, key: string): Promise<string> =>
    existsSync(file)
      ? await git(look, '/', ['config', '--file', file, '--get', key]).catch(
          whenUntold('', '', look),
        )
      : ''
  const modules = `${path.sep}modules${path.sep}`
  // A name may hold `modules` as well.
  for (let at = own.lastIndexOf(modules); at > 0; ) {
    const url = await read(
      path.join(own.slice(0, at), 'config'),
      `submodule.${own.slice(at + modules.length)}.url`,
    )
    if (url.trim() !== '') return url.trim()
    at = own.lastIndexOf(modules, at - 1)
  }
  for (const dir of [damagedName(own), own]) {
    const url = await read(path.join(dir, 'config'), 'remote.origin.url')
    if (url.trim() !== '') return url.trim()
  }
  return undefined
}
export async function submoduleDirs(
  gitDir: string,
): Promise<{ all: string[]; cut: string[]; unfilled: boolean }> {
  const all: string[] = []
  const cut: string[] = []
  let unfilled = false
  // A submodule's name may have slashes, so `modules/lib` may be a mere
  // folder. A git directory has two of these, whatever else it lost.
  const isGitDir = (dir: string): boolean =>
    ['HEAD', 'config', 'objects', 'refs'].filter((name) =>
      existsSync(path.join(dir, name)),
    ).length > 1
  const search = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const own = path.join(dir, entry.name)
      if (own.endsWith(SUBMODULE_ASIDE))
        cut.push(own.slice(0, -SUBMODULE_ASIDE.length))
      else if (isGitDir(own)) {
        const below = await submoduleDirs(own)
        all.push(own, ...below.all)
        cut.push(...below.cut)
        if (below.unfilled || existsSync(unfilledMark(own))) unfilled = true
      } else await search(own)
    }
  }
  await search(path.join(gitDir, 'modules'))
  return { all, cut, unfilled }
}

/** Points a submodule's work tree and its git directory at each other. */
export async function linkWorkTree(
  workTree: string,
  gitDir: string,
  look: Look,
): Promise<void> {
  await writeFile(
    path.join(workTree, '.git'),
    `gitdir: ${path.relative(workTree, gitDir)}\n`,
  )
  await git(look, '/', [
    ...configOf(gitDir),
    '--replace-all',
    'core.worktree',
    path.relative(gitDir, workTree),
  ])
}

/**
 * Puts right what a submodule's `.git` file and config say of its place and
 * its origin, which git does not check: a file cut short still reads.
 * Answers whether anything was wrong.
 */
export async function reconnect(
  workTree: string,
  gitDir: string,
  origin: string,
  look: Look,
): Promise<boolean> {
  const link = await readFile(path.join(workTree, '.git'), 'utf8').catch(
    () => undefined,
  )
  const place = await configured(gitDir, 'core.worktree', look)
  const misplaced =
    link != null &&
    (path.resolve(workTree, link.replace(/^gitdir: |\n$/g, '')) !== gitDir ||
      (place != null && path.resolve(gitDir, place) !== workTree))
  if (misplaced) await linkWorkTree(workTree, gitDir, look)
  const lost = (await configured(gitDir, 'remote.origin.url', look)) !== origin
  if (lost) await setOrigin(gitDir, origin, look)
  return misplaced || lost
}
