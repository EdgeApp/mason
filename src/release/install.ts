import { execFile, execFileSync } from 'node:child_process'
import { createHash, sign, verify, type KeyObject } from 'node:crypto'
import {
  chmodSync,
  createReadStream,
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
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { baseEnvironment } from '../builder/config.js'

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
 * Gives an extracted release's runtime to the prefix's shared
 * `node/<version>/`, as the launcher does for a release an older installer
 * put in place: the runtime moves there when the prefix has none of that
 * version, and the release keeps the link `node -> ../node/<version>`; the
 * same runtime already there replaces the release's copy with that link; a
 * different one is left alone, and the release keeps and runs its own.
 */
async function shareRuntime(
  release: string,
  prefix: string,
  log: (line: string) => void,
): Promise<void> {
  const version = releaseNodeVersion(release)
  const own = path.join(release, 'node')
  if (version == null || !existsSync(path.join(own, 'bin', 'node'))) return
  if (lstatSync(own).isSymbolicLink()) return
  const shared = path.join(prefix, 'node', version)
  const link = (): void => {
    symlinkSync(path.join('..', 'node', version), own)
  }
  if (!existsSync(path.join(shared, 'bin', 'node'))) {
    // Nothing runs a runtime without its node, so a broken one can go.
    rmSync(shared, { recursive: true, force: true })
    mkdirSync(path.dirname(shared), { recursive: true })
    // 755 whatever the umask: the service's user must reach the runtime.
    chmodSync(path.dirname(shared), 0o755)
    renameSync(own, shared)
    link()
    return
  }
  if (
    (await fileSha256(path.join(shared, 'bin', 'node'))) ===
    (await fileSha256(path.join(own, 'bin', 'node')))
  ) {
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
 * Installs a verified release tarball beside the running version in
 * `<prefix>/<version>` and repoints `<prefix>/current` and the `mason` and
 * `masond` links. A version already installed with the same digest is left
 * as is. The release's Node.js runtime goes to the prefix's shared
 * `node/<version>/` (see `shareRuntime`).
 */
export async function installTarball(
  tarball: string,
  layout: { prefix: string; bindir: string },
  manifest: ReleaseManifest,
  options: { log?: (line: string) => void } = {},
): Promise<string> {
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
  const dest = path.join(layout.prefix, manifest.version)
  const marker = path.join(dest, '.sha256')
  if (!(existsSync(marker) && readFileSync(marker, 'utf8').trim() === digest)) {
    const partial = `${dest}.partial`
    rmSync(partial, { recursive: true, force: true })
    mkdirSync(partial, { recursive: true })
    await run('tar', ['-xzf', tarball, '-C', partial, '--strip-components=1'], {
      env: baseEnvironment(),
    })
    const missing = tarballEntries.filter(
      (entry) => !existsSync(path.join(partial, entry)),
    )
    if (missing.length > 0) {
      rmSync(partial, { recursive: true, force: true })
      throw new Error(
        `The tarball is not a Mason release: it has no ${missing.join(', ')}`,
      )
    }
    await shareRuntime(partial, layout.prefix, log)
    writeFileSync(path.join(partial, '.sha256'), digest + '\n')
    rmSync(dest, { recursive: true, force: true })
    renameSync(partial, dest)
  }
  const relink = (target: string, link: string): void => {
    const temporary = `${link}.${process.pid}`
    rmSync(temporary, { force: true })
    symlinkSync(target, temporary)
    renameSync(temporary, link)
  }
  const previous = currentRelease(layout.prefix)
  relink(manifest.version, path.join(layout.prefix, 'current'))
  mkdirSync(layout.bindir, { recursive: true })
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
