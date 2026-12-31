import { execFile, execFileSync } from 'node:child_process'
import {
  createHash,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto'
import {
  chmodSync,
  chownSync,
  constants,
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { baseEnvironment } from '../builder/config.js'
import { changeableByOthers, type Changeable } from './rootOnly.js'

const run = promisify(execFile)

/** What a release a master pushes says about one tarball; the master signs it. */
export interface ReleaseManifest {
  version: string
  platform: string
  sha256: string
}

const canonical = (manifest: ReleaseManifest): Buffer =>
  Buffer.from(
    `mason-release-v1\n${manifest.version}\n${manifest.platform}\n${manifest.sha256}\n`,
  )

/** Signs a release manifest with the master's ML-DSA key. */
export function signRelease(
  manifest: ReleaseManifest,
  privateKey: KeyObject,
): string {
  return sign(null, canonical(manifest), privateKey).toString('base64')
}

export function verifyRelease(
  manifest: ReleaseManifest,
  signature: string,
  publicKey: KeyObject,
): boolean {
  try {
    return verify(
      null,
      canonical(manifest),
      publicKey,
      Buffer.from(signature, 'base64'),
    )
  } catch {
    return false
  }
}

const parse = (version: string): number[] =>
  version.split(/[.-]/).slice(0, 3).map(Number)

/**
 * Orders two release versions as semver does: by x.y.z, then a prerelease
 * before its release, then prerelease identifiers (numeric ones by value).
 */
export function compareSemver(a: string, b: string): number {
  const [x, y] = [parse(a), parse(b)]
  for (let i = 0; i < 3; i++) if (x[i]! !== y[i]!) return x[i]! - y[i]!
  const [p, q] = [a, b].map((value) => value.split('-').slice(1).join('-'))
  if (p === q) return 0
  if (p === '') return 1
  if (q === '') return -1
  const [ps, qs] = [p!.split('.'), q!.split('.')]
  for (let i = 0; i < Math.max(ps.length, qs.length); i++) {
    const [m, n] = [ps[i], qs[i]]
    if (m == null) return -1
    if (n == null) return 1
    if (m === n) continue
    const [mNumeric, nNumeric] = [/^\d+$/.test(m), /^\d+$/.test(n)]
    if (mNumeric && nNumeric) return Number(m) - Number(n)
    if (mNumeric !== nNumeric) return mNumeric ? -1 : 1
    return m < n ? -1 : 1
  }
  return 0
}

export const major = (version: string): number => parse(version)[0]!

/** This process's platform as release tarballs name it. */
export function releasePlatform(
  platform = process.platform,
  arch = process.arch,
): string {
  return `${platform === 'darwin' ? 'darwin' : 'linux'}-${arch === 'arm64' ? 'arm64' : 'x64'}`
}

export async function fileSha256(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/**
 * How the running Mason was installed: `system`, under /opt/mason,
 * updated through the helper; `user`, under ~/.mason/app; `checkout`, a
 * source tree. A user install always names its `bindir`, so nothing links
 * its programs into a home's ~/.local/bin by default.
 */
export type RunningInstall =
  | {
      kind: 'system' | 'checkout'
      /** The directory holding `lib/`. */
      appRoot: string
      /** The directory holding the versions, for release installs. */
      prefix?: string
    }
  | {
      kind: 'user'
      /** The directory holding `lib/`. */
      appRoot: string
      /** The directory holding the versions. */
      prefix?: string
      /** Where it links `mason` and `masond`: `~/.local/bin` for the running install. */
      bindir: string
    }

/**
 * A release directory's entry points: `bin/masond` (and the root `mason`
 * link to `bin/mason`) from 2.x, the `mason` launcher before.
 */
const releaseEntries = ['mason', path.join('bin', 'masond')]

/** Whether `dir` holds an installed release: an entry point and its `.sha256`. */
const isRelease = (dir: string): boolean =>
  releaseEntries.some((entry) => existsSync(path.join(dir, entry))) &&
  existsSync(path.join(dir, '.sha256'))

export function runningInstall(
  appRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url))),
  home = homedir(),
): RunningInstall {
  const release = isRelease(appRoot)
  if (!release) return { kind: 'checkout', appRoot }
  const prefix = path.dirname(appRoot)
  if (!prefix.startsWith(home + path.sep))
    return { kind: 'system', appRoot, prefix }
  return {
    kind: 'user',
    appRoot,
    prefix,
    bindir: path.join(home, '.local', 'bin'),
  }
}

/** The program a service runs: the stable `current` masond of a release install, else Node and the CLI. */
export function serviceProgram(
  install: RunningInstall,
  execPath: string,
  script: string,
): string[] {
  if (install.kind === 'checkout' || install.prefix == null)
    return [execPath, script]
  return [path.join(install.prefix, 'current', 'bin', 'masond')]
}

/** A release's directory under the install prefix, or a failed install of one. */
const releaseDirectory = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\.partial)?$/
/** A failed install younger than this may still be one in progress. */
const PARTIAL_AGE_MS = 60 * 60 * 1000

/** The command lines of this computer's processes, or none when `ps` fails. */
export function processCommands(): string[] | undefined {
  try {
    return execFileSync('ps', ['axww', '-o', 'command='], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }).split('\n')
  } catch {
    return undefined
  }
}

/**
 * Removes installed releases under `prefix` but the last two: the ones in
 * `keep` (the release now current and the one that ran before it), topped
 * up with the most recently installed others when `keep` names fewer than
 * two. A release a running process uses stays too, as does every release
 * when the processes cannot be listed. Failed installs (`.partial`) go once
 * they are an hour old. Only directories holding a release's `mason` and
 * `.sha256` are touched. It never throws: what it cannot remove is listed
 * as failed. Removed names are oldest first, then each shared Node runtime
 * (`node/<version>`) that no release left names in its `node-version` and
 * no process runs.
 */
export function pruneReleases(
  prefix: string,
  keep: string[],
  options: { commands?: string[] | undefined; now?: number } = {},
): { removed: string[]; failed: string[] } {
  const removed: string[] = []
  const failed: string[] = []
  let entries
  try {
    entries = readdirSync(prefix, { withFileTypes: true })
  } catch {
    return { removed, failed }
  }
  const at = (name: string): number | undefined => {
    try {
      return statSync(path.join(prefix, name)).mtimeMs
    } catch {
      return undefined
    }
  }
  const now = options.now ?? Date.now()
  const candidates = entries
    .filter((entry) => entry.isDirectory() && releaseDirectory.test(entry.name))
    .map((entry) => ({ name: entry.name, at: at(entry.name) }))
    .filter((entry): entry is { name: string; at: number } => entry.at != null)
  const partials = candidates.filter(
    (entry) =>
      entry.name.endsWith('.partial') && now - entry.at > PARTIAL_AGE_MS,
  )
  const installed = candidates
    .filter(
      (entry) =>
        !entry.name.endsWith('.partial') &&
        isRelease(path.join(prefix, entry.name)),
    )
    .sort((a, b) => b.at - a.at)
  const commands = 'commands' in options ? options.commands : processCommands()
  let real = prefix
  try {
    real = realpathSync(prefix)
  } catch {}
  const running = (name: string): boolean =>
    commands == null ||
    commands.some(
      (line) =>
        line.includes(`${real}/${name}/`) ||
        line.includes(`${prefix}/${name}/`),
    )
  const kept = new Set(
    keep.filter((name) => installed.some((entry) => entry.name === name)),
  )
  for (const release of installed) if (kept.size < 2) kept.add(release.name)
  const old = [
    ...partials,
    ...installed.filter(
      (entry) => !kept.has(entry.name) && !running(entry.name),
    ),
  ].sort((a, b) => a.at - b.at)
  for (const { name } of old)
    try {
      rmSync(path.join(prefix, name), { recursive: true, force: true })
      removed.push(name)
    } catch {
      failed.push(name)
    }
  // The shared runtimes no release left names and no process runs.
  const runtimes = path.join(prefix, 'node')
  let shared: string[] = []
  try {
    shared = readdirSync(runtimes, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && nodeVersion.test(entry.name))
      .map((entry) => entry.name)
      .sort()
  } catch {}
  // The releases, `.partial` ones too, read again after the runtimes: an
  // install that shared a runtime since prune began names it by now.
  let releases = entries.filter((entry) => !removed.includes(entry.name))
  try {
    releases = readdirSync(prefix, { withFileTypes: true })
  } catch {}
  const named = new Set(
    releases
      .filter(
        (entry) => entry.isDirectory() && releaseDirectory.test(entry.name),
      )
      .map((entry) => releaseNodeVersion(path.join(prefix, entry.name))),
  )
  for (const version of shared) {
    if (named.has(version) || running(path.join('node', version))) continue
    try {
      rmSync(path.join(runtimes, version), { recursive: true, force: true })
      removed.push(`node/${version}`)
    } catch {
      failed.push(`node/${version}`)
    }
  }
  return { removed, failed }
}

/** A Node.js runtime's version as a release names it, and its shared directory. */
const nodeVersion = /^v\d+\.\d+\.\d+$/

/**
 * The Node.js version a release's `node-version` names, or none: a release
 * before the shared runtime (2.8.0) has no such file.
 */
function releaseNodeVersion(release: string): string | undefined {
  try {
    const version = readFileSync(
      path.join(release, 'node-version'),
      'utf8',
    ).trim()
    return nodeVersion.test(version) ? version : undefined
  } catch {
    return undefined
  }
}

/**
 * A directory of its own beside `dest` for one install to work in. Two
 * installs into one prefix (two hosts of a computer, or a host and a worker)
 * then never touch each other's files, with no lock that a crash could leave
 * held; `pruneReleases` removes what a crash leaves.
 */
const ownPartial = (dest: string): string =>
  `${dest}-${process.pid}${randomBytes(4).toString('hex')}.partial`

/**
 * Puts `from` in place of `to`, which moves to `aside` first and then goes;
 * false, with `from` where it was, when another install put its own there in
 * between.
 */
function replaceDirectory(from: string, to: string, aside: string): boolean {
  let moved = true
  try {
    renameSync(to, aside)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    moved = false
  }
  try {
    renameSync(from, to)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST') {
      if (moved) renameSync(aside, to)
      throw error
    }
    rmSync(aside, { recursive: true, force: true })
    return false
  }
  rmSync(aside, { recursive: true, force: true })
  return true
}

/**
 * Lets every account read an installed release, and only its owner write it,
 * whatever the umask and the modes it was built with: the service's user runs
 * what root installed.
 */
async function readable(dir: string): Promise<void> {
  await run('chmod', ['-R', 'go=rX', dir], { env: baseEnvironment() })
}

/** Makes a directory, and those missing above it, that every account can reach whatever the umask. */
function makeReachable(dir: string): void {
  const first = mkdirSync(dir, { recursive: true })
  if (first == null) return
  for (let made = dir; ; made = path.dirname(made)) {
    chmodSync(made, 0o755)
    if (made === first || made === path.dirname(made)) return
  }
}

/**
 * Copies a regular file into a new one that belongs to this account and that
 * no other can read. copyFile does neither: on macOS root's copy keeps the
 * owner, and everywhere the mode.
 */
export async function copyAnew(from: string, to: string): Promise<void> {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants
  const source = await open(from, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    if (!(await source.stat()).isFile())
      throw new Error(`${from} is not a regular file`)
    await pipeline(
      source.createReadStream({ autoClose: false }),
      createWriteStream(to, { flags: 'wx', mode: 0o600 }),
    )
  } finally {
    await source.close()
  }
}

/** Writes the digest that marks a release as installed. */
function writeDigest(release: string, digest: string): void {
  const file = path.join(release, '.sha256')
  writeFileSync(file, digest + '\n')
  chmodSync(file, 0o644)
}

/**
 * Makes the directory of the shared runtimes root's when root installs. One
 * it cannot change stays, and `programChangeable` finds it.
 */
function ownRuntimes(dir: string): void {
  // 755 whatever the umask: the service's user must reach the runtime.
  if (process.geteuid?.() === 0 && lstatSync(dir).uid !== 0)
    try {
      chownSync(dir, 0, 0)
    } catch {}
  chmodSync(dir, 0o755)
}

/**
 * Gives an extracted release's runtime to the prefix's shared
 * `node/<version>/`, as the launcher does for a release an older installer
 * put in place: the runtime moves there when the prefix has none of that
 * version, and the release keeps the link `node -> ../node/<version>`; the
 * same runtime already there replaces the release's copy with that link; a
 * different one is left alone, and the release keeps and runs its own.
 * The same runtime with files that `foreign` finds is replaced by this one.
 */
async function shareRuntime(
  release: string,
  prefix: string,
  log: (line: string) => void,
  foreign: (dir: string) => boolean,
): Promise<void> {
  const version = releaseNodeVersion(release)
  const own = path.join(release, 'node')
  if (version == null || !existsSync(path.join(own, 'bin', 'node'))) return
  if (lstatSync(own).isSymbolicLink()) return
  const shared = path.join(prefix, 'node', version)
  const link = (): void => {
    symlinkSync(path.join('..', 'node', version), own)
  }
  const there = existsSync(path.join(shared, 'bin', 'node'))
  const same =
    there &&
    (await fileSha256(path.join(shared, 'bin', 'node'))) ===
      (await fileSha256(path.join(own, 'bin', 'node')))
  if (!there || (same && foreign(shared))) {
    mkdirSync(path.dirname(shared), { recursive: true })
    ownRuntimes(path.dirname(shared))
    // Nothing runs a runtime without its node, so a broken one can go; a
    // process that runs the same one keeps the file it started from.
    if (!replaceDirectory(own, shared, path.join(release, 'node-replaced'))) {
      await shareRuntime(release, prefix, log, foreign)
      return
    }
    link()
    return
  }
  if (same) {
    rmSync(own, { recursive: true, force: true })
    link()
    return
  }
  log(
    `Node ${version} in ${path.join(prefix, 'node')} differs from this release's: the release runs its own`,
  )
}

/** The release `<prefix>/current` points at, if any. */
export function currentRelease(prefix: string): string | undefined {
  try {
    return path.basename(readlinkSync(path.join(prefix, 'current')))
  } catch {
    return undefined
  }
}

/** What a release tarball must hold: Mason's two programs, the engine and the service's code. */
const tarballEntries = [
  path.join('bin', 'masond'),
  path.join('bin', 'mason'),
  path.join('bin', 'mason-engine'),
  path.join('lib', 'cli.js'),
]

/**
 * Whether root installs over a directory with files that another account can
 * change: a tarball unpacked by Mason 2.17 or earlier kept the owner it was
 * built with. Without root, whoever installs owns the files.
 */
const foreignToRoot = (dir: string): boolean =>
  process.geteuid?.() === 0 && changeableByOthers([dir]) != null

/**
 * Unpacks a release's tarball into a directory. As root, root owns every
 * file.
 */
async function unpack(tarball: string, into: string): Promise<void> {
  mkdirSync(into, { recursive: true })
  await run(
    'tar',
    ['-xzf', tarball, '-C', into, '--strip-components=1', '--no-same-owner'],
    { env: baseEnvironment() },
  )
}

/** Where a release keeps the tarball it came from, its sums and `install.sh`. */
export const KEPT = 'release'

/** Points `link` at `target`, in one step. */
function relink(target: string, link: string): void {
  const temporary = `${link}.${process.pid}`
  rmSync(temporary, { force: true })
  symlinkSync(target, temporary)
  renameSync(temporary, link)
}

/** The installed release's digest, or undefined when `dest` holds none. */
function installedDigest(dest: string): string | undefined {
  try {
    return readFileSync(path.join(dest, '.sha256'), 'utf8').trim()
  } catch {
    return undefined
  }
}

/**
 * Unpacks the installed current release again as root, from the tarball it
 * keeps in `release/`, when an account other than root can change its files:
 * Mason 2.17 and earlier installed them so. Only a tarball and digest that
 * root alone can change are used. Services keep running: the paths and
 * contents stay.
 */
export async function renewRelease(
  prefix: string,
  options: {
    log?: (line: string) => void
    changeable?: (paths: string[]) => Changeable | undefined
  } = {},
): Promise<void> {
  const changeable = options.changeable ?? changeableByOthers
  const version = currentRelease(prefix)
  if (version == null || !releaseDirectory.test(version))
    throw new Error(`${prefix} has no current release`)
  const dest = path.join(prefix, version)
  const kept = path.join(dest, KEPT)
  const marker = path.join(dest, '.sha256')
  const digest = readFileSync(marker, 'utf8').trim()
  // Mason 2.17 and earlier kept none of a release a master pushed.
  const files = (existsSync(kept) ? readdirSync(kept) : []).map((name) =>
    path.join(kept, name),
  )
  const tarball = files.find((file) =>
    path.basename(file).startsWith(`mason-${version}-`),
  )
  if (tarball == null) throw new Error(`${kept} has no tarball`)
  const found = changeable([marker, ...files])
  if (found != null)
    throw new Error(`user ${found.uid} can change ${found.file}`)
  if ((await fileSha256(tarball)) !== digest)
    throw new Error(`${tarball} is not the release that was installed`)
  const partial = ownPartial(dest)
  try {
    await unpack(tarball, partial)
    cpSync(kept, path.join(partial, KEPT), { recursive: true })
    await readable(partial)
    await shareRuntime(
      partial,
      prefix,
      options.log ?? ((): void => undefined),
      (dir) => changeable([dir]) != null,
    )
    writeDigest(partial, digest)
    // Swapped by name, so the release is missing only for a moment. When
    // another install put the release there meanwhile, that one stays.
    replaceDirectory(partial, dest, ownPartial(dest))
  } finally {
    rmSync(partial, { recursive: true, force: true })
  }
  // The link's own owner could point it elsewhere. An update that installed
  // another release meanwhile has made the link anew itself.
  if (currentRelease(prefix) === version)
    relink(version, path.join(prefix, 'current'))
}

/** Why a release that a master offers is not installed over one of another major version. */
export const anotherMajor = (offered: string, installed: string): string =>
  `Release ${offered} is another major version than ${installed}`

/**
 * Installs a verified release tarball beside the running version in
 * `<prefix>/<version>` and repoints `<prefix>/current` and the `mason` and
 * `masond` links. The tarball stays in the release's `release/`, with its
 * sums and the `install.sh` it carries, as `install.sh` leaves them:
 * `mason update`, a host's updater and `renewRelease` need them. A version
 * already installed so with the same digest is left as is, unless root
 * installs and another account can change its files. The
 * release's Node.js runtime goes to the prefix's shared `node/<version>/`
 * (see `shareRuntime`). Returns the directory of the release that is current
 * then.
 */
export async function installTarball(
  tarball: string,
  layout: { prefix: string; bindir: string },
  manifest: ReleaseManifest,
  options: {
    log?: (line: string) => void
    /** Whether root must replace a directory's files; tests stand in for root. */
    foreign?: (dir: string) => boolean
    /**
     * A master offers the release: one of the same major version that is
     * later and already current, which a host of another master on this
     * computer may have installed, stays current.
     */
    offered?: boolean
  } = {},
): Promise<string> {
  const foreign = options.foreign ?? foreignToRoot
  const log =
    options.log ??
    ((line: string): void => {
      console.log(line)
    })
  const digest = await fileSha256(tarball)
  if (digest !== manifest.sha256)
    throw new Error('The release tarball does not match its signed digest')
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version))
    throw new Error('Invalid release version')
  if (!/^[a-z0-9]+-[a-z0-9]+$/.test(manifest.platform))
    throw new Error('Invalid release platform')
  const later = async (): Promise<string | undefined> => {
    if (options.offered !== true) return undefined
    for (let looks = 1; ; looks++) {
      const current = currentRelease(layout.prefix)
      if (current == null) return undefined
      if (major(manifest.version) !== major(current))
        throw new Error(anotherMajor(manifest.version, current))
      if (compareSemver(current, manifest.version) <= 0) return undefined
      const release = path.join(layout.prefix, current)
      if (
        installedDigest(release) != null &&
        tarballEntries.every((entry) => existsSync(path.join(release, entry)))
      )
        return release
      // One that an interrupted install left missing or in part does not
      // count, but another install that replaces it takes it away only for a
      // moment.
      if (looks === 10) return undefined
      await sleep(100)
    }
  }
  const already = await later()
  if (already != null) return already
  const dest = path.join(layout.prefix, manifest.version)
  const installed = (): boolean =>
    installedDigest(dest) === digest &&
    existsSync(path.join(dest, KEPT, 'SHA256SUMS')) &&
    !foreign(dest)
  if (!installed()) {
    const partial = ownPartial(dest)
    try {
      const kept = path.join(partial, KEPT)
      makeReachable(layout.prefix)
      mkdirSync(kept, { recursive: true })
      const name = `mason-${manifest.version}-${manifest.platform}.tar.gz`
      const copy = path.join(kept, name)
      await copyAnew(tarball, copy)
      // What is unpacked is the copy, so that is what must match.
      if ((await fileSha256(copy)) !== digest)
        throw new Error('The release tarball changed while it was installed')
      await unpack(copy, partial)
      const missing = tarballEntries.filter(
        (entry) => !existsSync(path.join(partial, entry)),
      )
      if (missing.length > 0)
        throw new Error(
          `The tarball is not a Mason release: it has no ${missing.join(', ')}`,
        )
      const script = path.join(kept, 'install.sh')
      writeFileSync(
        path.join(kept, 'SHA256SUMS'),
        `${digest}  ${name}\n` +
          (existsSync(script)
            ? `${await fileSha256(script)}  install.sh\n`
            : ''),
      )
      await readable(partial)
      await shareRuntime(partial, layout.prefix, log, foreign)
      writeDigest(partial, digest)
      // Another install may have put this release there meanwhile. A try that
      // fails lost to one.
      for (
        let tries = 1;
        !installed() && !replaceDirectory(partial, dest, ownPartial(dest));
        tries++
      )
        if (tries === 5) throw new Error(`Could not put a release in ${dest}`)
    } finally {
      rmSync(partial, { recursive: true, force: true })
    }
  }
  // One that another install made current while this one unpacked.
  const meanwhile = await later()
  if (meanwhile != null) return meanwhile
  const previous = currentRelease(layout.prefix)
  relink(manifest.version, path.join(layout.prefix, 'current'))
  makeReachable(layout.bindir)
  for (const program of ['mason', 'masond'])
    relink(
      path.join(layout.prefix, 'current', 'bin', program),
      path.join(layout.bindir, program),
    )
  // Only the new release and the one before it stay installed; pruning
  // never fails an install that is already live.
  pruneReleases(layout.prefix, [
    manifest.version,
    ...(previous == null ? [] : [previous]),
  ])
  return dest
}
