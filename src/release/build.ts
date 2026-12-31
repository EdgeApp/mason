import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { baseEnvironment } from '../builder/config.js'
import { releasesRepository } from '../version.js'
import { copyDrivers, goBuild, goCommands, macHelpers } from './goBuild.js'
import { npmPack, type NpmPackOptions } from './npmPack.js'
import {
  download,
  extract,
  fetchText,
  type InstallContext,
} from '../worker/tools/common.js'

const run = promisify(execFile)

/**
 * Tarball platforms. `linux-x64` is Linux x86_64 (`uname` `x86_64` or
 * `amd64`). The others are Linux ARM64, macOS ARM64 and macOS x64.
 */
export const platforms = [
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
  'linux-arm64',
] as const
export type ReleasePlatform = (typeof platforms)[number]

/** The two archives a release publishes: the service tarball, and the CLI. */
export const releaseProducts = ['mason', 'cli'] as const
export type ReleaseProduct = (typeof releaseProducts)[number]

/**
 * `products` empty or omitted is both archives. An unknown name is refused
 * before anything is built.
 */
export function normalizeProducts(
  products: readonly string[] | undefined,
): ReleaseProduct[] {
  if (products == null || products.length === 0) return ['mason', 'cli']
  const out: ReleaseProduct[] = []
  for (const product of products) {
    if (product !== 'mason' && product !== 'cli')
      throw new Error(`Unknown product ${product}`)
    if (!out.includes(product)) out.push(product)
  }
  return out
}

export interface ReleaseOptions {
  /** The Mason repository (a checkout with `lib/` built). */
  repo: string
  version: string
  out: string
  platforms?: ReleasePlatform[]
  /** Which archives to build. Both when omitted. */
  products?: readonly ReleaseProduct[]
  /** The Node.js runtime each tarball carries; the builder's own by default. */
  nodeVersion?: string
  /** nodejs.org/dist, or a mirror for tests. */
  nodeSource?: string
  log?: (text: string) => void
  /** Production `node_modules`; built with `npm ci --omit=dev` when omitted. */
  modules?: string
  /** Builds the darwin-x64 argon2 binary, which argon2's package does not ship. */
  buildArgon2X64?: (argon2Dir: string, nodeVersion: string) => Promise<string>
  /**
   * The Go binaries, laid out as `goBuild` writes them
   * (`<dir>/<platform>/mason`, `<dir>/<platform>/mason-engine`, the
   * platform's `macHelpers` such as `<dir>/darwin-arm64/mason-usb-reenumerate`,
   * `<dir>/drivers`); built from `engine/` with `goBuild` when omitted.
   */
  binaries?: string
}

export const tarballName = (
  version: string,
  platform: ReleasePlatform,
): string => `mason-${version}-${platform}.tar.gz`

/** The CLI-only archive: `mason` and its drivers, no service. */
export const cliArchiveName = (
  version: string,
  platform: ReleasePlatform,
): string => `mason-cli-${version}-${platform}.tar.gz`

/**
 * The UDM conditioner's tarball: the stdlib-only Python package and what it
 * needs to run as a service on a UniFi Dream Machine, for any platform; the
 * gateway's own python3 runs it.
 */
export const udmTarballName = (version: string): string =>
  `mason-udm-conditioner-${version}-any.tar.gz`

const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/**
 * `bin/masond`, with the release's Node.js version (`v24.24.0`) baked in.
 * Releases that ship the same Node share one runtime at
 * `<prefix>/node/<version>/`, so its path, and with it a macOS Local Network
 * grant to that `node`, outlasts updates. Only an installed release shares
 * it: one in an install prefix, which holds the `current` link, in a
 * directory named for its version (`/opt/mason/2.9.0`). A release run from
 * anywhere else (a tarball extracted to `~/Downloads/mason-2.9.0`) runs its
 * own `node/` and moves nothing, so its folder's parent gains no `node/` and
 * the release still runs once moved. An installed release whose `node/` is
 * still a real directory (installed by an older installer) gives it to the
 * prefix when it can write there and the prefix has no runtime of that version,
 * leaving the link `node -> ../node/<version>`, which keeps the path of a
 * process already running from the release valid. A release that keeps a
 * real `node/` (a different runtime of the same version, or a prefix this
 * launcher may not write) runs it; any other runs the shared one. The shared
 * `node/` is made 755 whatever the umask: a root install under `umask 077`
 * (a pool VM's first boot) must still let the service's user run it.
 */
export const launcherScript = (nodeVersion: string): string => `#!/bin/sh
# Runs masond, Mason's service, with the Node.js runtime this release ships:
# its own node/, or the prefix's shared node/${nodeVersion}/.
dir=$(CDPATH= cd -- "$(dirname -- "$(readlink -f -- "$0" 2>/dev/null || echo "$0")")/.." && pwd)
prefix=$(CDPATH= cd -- "$dir/.." && pwd)
node=${nodeVersion}
shared=$prefix/node/$node
# Only a release in an install prefix (the current link beside it, its
# directory named for its version) gives its node/ to the prefix.
installed=
if [ -e "$prefix/current" ] || [ -L "$prefix/current" ]; then
  case \${dir##*/} in [0-9]*.[0-9]*.[0-9]*) installed=1 ;; esac
fi
if [ -n "$installed" ] && [ -d "$dir/node" ] && [ ! -L "$dir/node" ] && [ -x "$dir/node/bin/node" ] &&
  [ ! -e "$shared" ] && [ ! -L "$shared" ] && [ -w "$prefix" ]; then
  mkdir -p "$prefix/node" 2>/dev/null &&
    chmod 755 "$prefix/node" 2>/dev/null &&
    mv "$dir/node" "$shared" 2>/dev/null &&
    ln -s "../node/$node" "$dir/node" 2>/dev/null
fi
if [ -d "$dir/node" ] && [ ! -L "$dir/node" ]; then
  exec "$dir/node/bin/node" "$dir/lib/cli.js" "$@"
fi
exec "$shared/bin/node" "$dir/lib/cli.js" "$@"
`

async function sha256(file: string): Promise<string> {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** Every licence a tarball's dependencies carry, gathered into one notice. */
function licences(modules: string): string {
  const out: string[] = []
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const pkg = path.join(dir, entry.name)
      if (entry.name.startsWith('@')) {
        visit(pkg)
        continue
      }
      const file = readdirSync(pkg).find((name) =>
        /^licen[cs]e(\.|$)/i.test(name),
      )
      if (file != null)
        out.push(
          `## ${path.relative(modules, pkg)}\n\n${readFileSync(path.join(pkg, file), 'utf8').trim()}\n`,
        )
      if (existsSync(path.join(pkg, 'node_modules')))
        visit(path.join(pkg, 'node_modules'))
    }
  }
  visit(modules)
  return out.sort().join('\n')
}

/** Cross-compiles argon2 for darwin-x64 with node-gyp. */
export async function buildArgon2X64(
  argon2Dir: string,
  nodeVersion: string,
): Promise<string> {
  await run(
    'npx',
    [
      '--yes',
      'node-gyp@11',
      'rebuild',
      '--arch=x64',
      `--target=${nodeVersion}`,
    ],
    {
      cwd: argon2Dir,
      env: baseEnvironment(),
      maxBuffer: 64 * 1024 * 1024,
    },
  )
  return path.join(argon2Dir, 'build', 'Release', 'argon2.node')
}

/**
 * Which of `lib/` a release or the `@edge.app/mason` package ships: tests and
 * their helpers stay out, and so does tsc's copy of the web app, since the
 * nodes serve only its bundle.
 */
export function libFilter(lib: string): (source: string) => boolean {
  return (source) => {
    const parts = path.relative(lib, source).split(path.sep)
    return (
      !/\.test\.js(\.map)?$/.test(source) &&
      !parts.includes('test') &&
      (parts[0] !== 'web' || parts.length === 1 || parts[1] === 'bundles')
    )
  }
}

/** Copies the Go binaries of a platform into `<root>/bin`, and the drivers beside it. */
function placeBinaries(
  binaries: string,
  platform: ReleasePlatform,
  root: string,
  commands: readonly string[],
): void {
  mkdirSync(path.join(root, 'bin'), { recursive: true })
  for (const command of commands) {
    const from = path.join(binaries, platform, command)
    if (!existsSync(from))
      throw new Error(`${binaries} has no ${platform} ${command}`)
    copyFileSync(from, path.join(root, 'bin', command))
    chmodSync(path.join(root, 'bin', command), 0o755)
  }
  copyDrivers(path.join(binaries, 'drivers'), path.join(root, 'drivers'))
}

/** Packs `<parent>/<top>` into a tarball without extended attributes. */
async function pack(
  tarball: string,
  parent: string,
  top: string,
): Promise<void> {
  // No extended attributes, and on macOS no AppleDouble `._` files, which
  // Linux would unpack as real files beside each one.
  await run('tar', ['--no-xattrs', '-czf', tarball, '-C', parent, top], {
    env: { ...baseEnvironment(), COPYFILE_DISABLE: '1' },
  })
}

/** Replaces the one line `pattern` matches in a file's text, or fails naming the file. */
function stamp(
  text: string,
  pattern: RegExp,
  line: string,
  file: string,
): string {
  if (!pattern.test(text))
    throw new Error(`${file} has no version line to stamp`)
  return text.replace(pattern, line)
}

/**
 * Packs `udm-conditioner/` as `mason-udm-conditioner-<version>-any.tar.gz`:
 * `bin/mason-udm-conditioner`, the package's modules in
 * `lib/mason_udm_conditioner/` (its `VERSION` stamped), `share/` (the unit
 * and the on_boot.d hook), the stamped `pyproject.toml`, `README.md`, and
 * Mason's LICENSE and NOTICE. No interpreter and no bytecode: the gateway's
 * python3 runs it.
 */
async function packUdmConditioner(
  repo: string,
  version: string,
  work: string,
  out: string,
): Promise<string> {
  const source = path.join(repo, 'udm-conditioner')
  const top = `mason-udm-conditioner-${version}`
  const root = path.join(work, 'udm', top)
  const lib = path.join(root, 'lib', 'mason_udm_conditioner')
  mkdirSync(lib, { recursive: true })
  const modules = path.join(source, 'src', 'mason_udm_conditioner')
  for (const name of readdirSync(modules))
    if (name.endsWith('.py'))
      copyFileSync(path.join(modules, name), path.join(lib, name))
  writeFileSync(
    path.join(lib, '__init__.py'),
    stamp(
      readFileSync(path.join(lib, '__init__.py'), 'utf8'),
      /^VERSION = ".*"$/m,
      `VERSION = "${version}"`,
      'udm-conditioner/src/mason_udm_conditioner/__init__.py',
    ),
  )
  writeFileSync(
    path.join(root, 'pyproject.toml'),
    stamp(
      readFileSync(path.join(source, 'pyproject.toml'), 'utf8'),
      /^version = ".*"$/m,
      `version = "${version}"`,
      'udm-conditioner/pyproject.toml',
    ),
  )
  for (const dir of ['bin', 'share'])
    cpSync(path.join(source, dir), path.join(root, dir), { recursive: true })
  // Whatever the checkout's modes, the launcher and the boot hook run.
  chmodSync(path.join(root, 'bin', 'mason-udm-conditioner'), 0o755)
  chmodSync(path.join(root, 'share', '10-mason-udm-conditioner.sh'), 0o755)
  copyFileSync(path.join(source, 'README.md'), path.join(root, 'README.md'))
  for (const name of ['LICENSE', 'NOTICE'])
    copyFileSync(path.join(repo, name), path.join(root, name))
  const tarball = path.join(out, udmTarballName(version))
  await pack(tarball, path.dirname(root), top)
  return tarball
}

/**
 * Builds a release: one self-contained tarball per platform (the official
 * Node.js runtime verified against its SHASUMS256.txt, Mason's `lib/`,
 * production modules with that platform's argon2, Mason's LICENSE and NOTICE,
 * its dependencies' licences, `bin/masond`, the Go `bin/mason` and
 * `bin/mason-engine` with their `drivers/`, `release/install.sh`, and a root
 * `mason` link to `bin/mason` for 1.x links and services), `install.sh`, and `SHA256SUMS`
 * over them; and one CLI archive per platform (`bin/mason`, `drivers/`,
 * LICENSE and NOTICE) with `SHA256SUMS.cli` over those; and the UDM
 * conditioner's tarball with `SHA256SUMS.udm` over it. The CLI archives and
 * the conditioner stay out of `SHA256SUMS`, which is all a 1.x master or the
 * master, worker and host installs read.
 */
export async function buildRelease(options: ReleaseOptions): Promise<string[]> {
  if (!semver.test(options.version))
    throw new Error(`${options.version} is not a semver version`)
  const log = options.log ?? ((): void => undefined)
  const nodeVersion = options.nodeVersion ?? process.versions.node
  const nodeSource = options.nodeSource ?? 'https://nodejs.org/dist'
  const work = path.join(options.out, '.work')
  rmSync(work, { recursive: true, force: true })
  mkdirSync(work, { recursive: true })
  mkdirSync(options.out, { recursive: true })
  const products = normalizeProducts(options.products)
  const wantMason = products.includes('mason')
  const wantCli = products.includes('cli')
  const chosen = options.platforms ?? platforms
  // The service tarball carries the node and its web app. Checked before the
  // licence files, which a directory with neither also lacks.
  if (wantMason) {
    const bundles = path.join(options.repo, 'lib', 'web', 'bundles')
    if (
      !existsSync(path.join(options.repo, 'lib', 'cli.js')) ||
      !existsSync(path.join(bundles, 'index.html')) ||
      !existsSync(path.join(bundles, 'THIRD_PARTY_LICENCES.md'))
    )
      throw new Error('Build lib/ first (npm run build)')
  }
  // Apache-2.0 section 4: every redistribution carries the licence and the
  // NOTICE, and a release is one.
  const legal = ['LICENSE', 'NOTICE']
  if (legal.some((name) => !existsSync(path.join(options.repo, name))))
    throw new Error(`LICENSE and NOTICE must be at the root of ${options.repo}`)
  if (
    wantMason &&
    !existsSync(path.join(options.repo, 'udm-conditioner', 'pyproject.toml'))
  )
    throw new Error(`${options.repo} has no udm-conditioner/ to release`)

  // A CLI-only release carries neither the node nor production modules.
  let masonModules = ''
  let notice = ''
  let nodeSums = ''
  if (wantMason) {
    const bundled = path.join(
      options.repo,
      'lib',
      'web',
      'bundles',
      'THIRD_PARTY_LICENCES.md',
    )
    let modules = options.modules
    if (modules == null) {
      const deps = path.join(work, 'deps')
      mkdirSync(deps)
      for (const file of ['package.json', 'package-lock.json'])
        copyFileSync(path.join(options.repo, file), path.join(deps, file))
      log('$ npm ci --omit=dev --ignore-scripts\n')
      await run(
        'npm',
        ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
        {
          cwd: deps,
          env: baseEnvironment(),
          maxBuffer: 64 * 1024 * 1024,
        },
      )
      modules = path.join(deps, 'node_modules')
    }
    masonModules = modules
    // React and the web app's other packages are development dependencies,
    // so the production modules leave them out; the bundle lists theirs.
    notice = `${licences(modules)}\n# Bundled into the web app (lib/web/bundles)\n\n${readFileSync(bundled, 'utf8')}`
    nodeSums = await fetchText(`${nodeSource}/v${nodeVersion}/SHASUMS256.txt`)
  }
  const binaries =
    options.binaries ??
    (await goBuild({
      repo: options.repo,
      version: options.version,
      out: path.join(work, 'go'),
      platforms: chosen,
      log,
    }))
  const files: string[] = []
  const cliFiles: string[] = []
  const context: InstallContext = {
    toolsDir: work,
    sources: {
      node: nodeSource,
      rust: '',
      adoptium: '',
      android: '',
      python: '',
      go: '',
      rubyBuild: '',
      portableRuby: '',
    },
    os: 'macos',
    arch: 'arm64',
    log,
  }

  for (const platform of chosen) {
    if (wantMason) {
      const top = `mason-${options.version}`
      const root = path.join(work, platform, top)
      mkdirSync(root, { recursive: true })
      // The Node.js runtime, verified against the release's published sums.
      const runtime = `node-v${nodeVersion}-${platform}.tar.gz`
      const line = nodeSums
        .split('\n')
        .find((entry) => entry.trim().endsWith(`  ${runtime}`))
      if (line == null)
        throw new Error(`Node.js ${nodeVersion} publishes no ${runtime}`)
      const archive = path.join(work, runtime)
      if (!existsSync(archive))
        await download(
          `${nodeSource}/v${nodeVersion}/${runtime}`,
          archive,
          { algorithm: 'sha256', digest: line.trim().split(/\s+/)[0]! },
          context,
        )
      const node = path.join(root, 'node')
      await extract(archive, node, 1)
      for (const extra of [
        'include',
        'share',
        'lib',
        'CHANGELOG.md',
        'README.md',
      ])
        rmSync(path.join(node, extra), { recursive: true, force: true })
      for (const name of readdirSync(path.join(node, 'bin')))
        if (name !== 'node')
          rmSync(path.join(node, 'bin', name), { force: true })
      // Mason itself, with the web app's bundle (lib/web/bundles), without its tests.
      cpSync(path.join(options.repo, 'lib'), path.join(root, 'lib'), {
        recursive: true,
        filter: libFilter(path.join(options.repo, 'lib')),
      })
      // The fonts, icons and logo the web app is drawn with, and their licences.
      cpSync(path.join(options.repo, 'assets'), path.join(root, 'assets'), {
        recursive: true,
      })
      // Apple's Profile Service roots, which hosts verify device callbacks against.
      mkdirSync(path.join(root, 'src', 'devices'), { recursive: true })
      for (const name of readdirSync(path.join(options.repo, 'src', 'devices')))
        if (name.endsWith('.pem'))
          copyFileSync(
            path.join(options.repo, 'src', 'devices', name),
            path.join(root, 'src', 'devices', name),
          )
      const pkg = JSON.parse(
        readFileSync(path.join(options.repo, 'package.json'), 'utf8'),
      ) as Record<string, unknown>
      writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify(
          {
            name: pkg.name,
            version: options.version,
            private: true,
            type: 'module',
            ...(pkg.license == null ? {} : { license: pkg.license }),
            // Where `mason releases fetch` and updates find later releases.
            ...(pkg.repository == null ? {} : { repository: pkg.repository }),
            ...(pkg.masonReleases == null
              ? {}
              : { masonReleases: pkg.masonReleases }),
            dependencies: pkg.dependencies,
          },
          null,
          2,
        ) + '\n',
      )
      // npm's links stay as it made them, inside node_modules: cpSync would
      // point them at the directory of this build.
      cpSync(masonModules, path.join(root, 'node_modules'), {
        recursive: true,
        verbatimSymlinks: true,
      })
      // Only this platform's argon2 binary. `npm ci` compiled one for the
      // building computer into build/, which node-gyp-build would load before
      // the prebuild, so it goes.
      rmSync(path.join(root, 'node_modules', 'argon2', 'build'), {
        recursive: true,
        force: true,
      })
      const prebuilds = path.join(root, 'node_modules', 'argon2', 'prebuilds')
      if (existsSync(prebuilds))
        for (const name of readdirSync(prebuilds))
          if (name !== platform)
            rmSync(path.join(prebuilds, name), { recursive: true, force: true })
      if (
        platform === 'darwin-x64' &&
        !existsSync(path.join(prebuilds, platform))
      ) {
        const built = await (options.buildArgon2X64 ?? buildArgon2X64)(
          path.join(masonModules, 'argon2'),
          nodeVersion,
        )
        mkdirSync(path.join(prebuilds, platform), { recursive: true })
        copyFileSync(built, path.join(prebuilds, platform, 'argon2.node'))
      }
      writeFileSync(path.join(root, 'THIRD_PARTY_LICENCES.md'), notice)
      for (const name of legal)
        copyFileSync(path.join(options.repo, name), path.join(root, name))
      // The service runs mason-engine, and mason-engine its helpers from
      // beside itself.
      placeBinaries(binaries, platform, root, [
        ...goCommands,
        ...(macHelpers[platform] ?? []),
      ])
      // The runtime's own version, which names its shared directory.
      writeFileSync(path.join(root, 'node-version'), `v${nodeVersion}\n`)
      writeFileSync(
        path.join(root, 'bin', 'masond'),
        launcherScript(`v${nodeVersion}`),
        { mode: 0o755 },
      )
      // Whatever the builder's umask, everyone may run it, as a root install needs.
      chmodSync(path.join(root, 'bin', 'masond'), 0o755)
      // `mason update` and a host's updater run the installed release's copy,
      // however the release came to be installed.
      mkdirSync(path.join(root, 'release'))
      copyFileSync(
        path.join(options.repo, 'install.sh'),
        path.join(root, 'release', 'install.sh'),
      )
      // 1.x links and service units run <release>/mason.
      symlinkSync(path.join('bin', 'mason'), path.join(root, 'mason'))
      const tarball = path.join(
        options.out,
        tarballName(options.version, platform),
      )
      await pack(tarball, path.join(work, platform), top)
      files.push(tarball)
      log(`Built ${path.basename(tarball)}\n`)
    }

    if (wantCli) {
      const cliTop = `mason-cli-${options.version}`
      const cliRoot = path.join(work, `cli-${platform}`, cliTop)
      placeBinaries(binaries, platform, cliRoot, ['mason'])
      for (const name of legal)
        copyFileSync(path.join(options.repo, name), path.join(cliRoot, name))
      const cliArchive = path.join(
        options.out,
        cliArchiveName(options.version, platform),
      )
      await pack(cliArchive, path.dirname(cliRoot), cliTop)
      cliFiles.push(cliArchive)
      log(`Built ${path.basename(cliArchive)}\n`)
    }
  }
  if (wantMason) {
    const installer = path.join(options.out, 'install.sh')
    copyFileSync(path.join(options.repo, 'install.sh'), installer)
    files.push(installer)
  }
  const sumsOf = async (list: string[], name: string): Promise<string> => {
    const lines: string[] = []
    for (const file of list)
      lines.push(`${await sha256(file)}  ${path.basename(file)}`)
    writeFileSync(path.join(options.out, name), lines.join('\n') + '\n')
    return path.join(options.out, name)
  }
  const built: string[] = []
  if (wantMason) {
    built.push(...files, await sumsOf(files, 'SHA256SUMS'))
    // The UDM conditioner ships with the service release: install.sh's
    // udm-conditioner role downloads it from the same release.
    const udm = await packUdmConditioner(
      options.repo,
      options.version,
      work,
      options.out,
    )
    log(`Built ${path.basename(udm)}\n`)
    built.push(udm, await sumsOf([udm], 'SHA256SUMS.udm'))
  }
  if (wantCli) built.push(...cliFiles, await sumsOf(cliFiles, 'SHA256SUMS.cli'))
  rmSync(work, { recursive: true, force: true })
  return built
}

/**
 * `gh release create`'s arguments. A prerelease is never marked latest, so
 * nothing that installs `releases/latest` picks it up.
 */
export function releaseCreateArgs(
  tag: string,
  repository: string,
  version: string,
  files: string[],
  prerelease = false,
): string[] {
  return [
    'release',
    'create',
    tag,
    '--repo',
    repository,
    '--title',
    `Mason ${version}`,
    '--notes',
    `Mason ${version}`,
    ...(prerelease ? ['--prerelease', '--latest=false'] : []),
    ...files,
  ]
}

/**
 * The version a release is cut as: the checkout's package.json version, or a
 * prerelease of it (`1.0.0-dev.2`), so the repository always carries the
 * version it ships. A published release's tag is `v<version>`, and a
 * prerelease version is always published as a prerelease.
 */
export function releaseVersion(
  repoVersion: string,
  options: { version?: string; tag?: string; prerelease?: boolean } = {},
): { version: string; prerelease: boolean } {
  const version = options.version ?? repoVersion
  if (version !== repoVersion && !version.startsWith(`${repoVersion}-`))
    throw new Error(
      `package.json says ${repoVersion}: release ${repoVersion} or a prerelease of it such as ${repoVersion}-dev.1, not ${version}`,
    )
  if (options.tag != null && options.tag !== `v${version}`)
    throw new Error(`Tag ${version} as v${version}, not ${options.tag}`)
  return {
    version,
    prerelease: version.includes('-') || options.prerelease === true,
  }
}

/** `scripts/release.ts --out <dir> [--version <package.json version[-pre]>] [--platform <p>]… [--product mason|cli]… [--publish v<version> [--prerelease]]`. */
export async function releaseMain(
  argv: string[],
  repo: string,
  overrides: {
    /** Build options tests replace: sources, modules, the log. */
    build?: Partial<ReleaseOptions>
    /** Runs `gh` with these arguments. */
    gh?: (args: string[]) => Promise<void>
    /** Packs the npm packages; `npmPack` by default. */
    pack?: (options: NpmPackOptions) => Promise<string[]>
  } = {},
): Promise<number> {
  const value = (flag: string): string | undefined => {
    const i = argv.indexOf(flag)
    return i < 0 ? undefined : argv[i + 1]
  }
  const out = value('--out')
  if (out == null) {
    console.error(
      'Usage: scripts/release.ts --out <dir> [--version <package.json version[-pre]>] [--platform <p>]… [--product mason|cli]… [--publish v<version> [--repo <owner/name>] [--prerelease]]',
    )
    return 2
  }
  const pkg = JSON.parse(
    readFileSync(path.join(repo, 'package.json'), 'utf8'),
  ) as Parameters<typeof releasesRepository>[0] & { version: string }
  const tag = value('--publish')
  const asked = value('--version')
  const { version, prerelease } = releaseVersion(pkg.version, {
    ...(asked == null ? {} : { version: asked }),
    ...(tag == null ? {} : { tag }),
    prerelease: argv.includes('--prerelease'),
  })
  const askedProducts = argv.flatMap((arg, i) =>
    arg === '--product' ? [argv[i + 1]] : [],
  )
  if (
    askedProducts.some((product) => product == null || product.startsWith('--'))
  )
    throw new Error('--product needs mason or cli')
  const products = normalizeProducts(
    askedProducts.filter((product): product is string => product != null),
  )
  const chosen = argv.flatMap((arg, i) =>
    arg === '--platform' ? [argv[i + 1] as ReleasePlatform] : [],
  )
  for (const platform of chosen)
    if (!platforms.includes(platform))
      throw new Error(`Unknown platform ${platform}`)
  const log = (text: string): void => {
    process.stdout.write(text)
  }
  const outDir = path.resolve(out)
  const releasePlatforms: ReleasePlatform[] =
    chosen.length === 0 ? [...platforms] : chosen
  // One Go build serves both the release and the npm packages.
  const goOut = path.join(outDir, '.go')
  const binaries =
    overrides.build?.binaries ??
    (await goBuild({
      repo,
      version,
      out: goOut,
      platforms: releasePlatforms,
      log,
    }))
  const files = await buildRelease({
    repo,
    version,
    out: outDir,
    platforms: releasePlatforms,
    products,
    log,
    ...overrides.build,
    binaries,
  })
  // The npm packages go beside the release, in <out>/npm, and are never
  // published: --publish uploads only the release's own files. A single
  // product builds one archive family and skips the packages.
  const building = normalizeProducts(overrides.build?.products ?? products)
  const both = building.includes('mason') && building.includes('cli')
  if (both) {
    const tarballs = await (overrides.pack ?? npmPack)({
      repo,
      out: outDir,
      version,
      platforms: releasePlatforms,
      binaries,
      log,
    })
    log(
      `Packed ${tarballs.length} npm packages into ${path.join(outDir, 'npm')}\n`,
    )
  }
  rmSync(path.join(outDir, 'stage'), { recursive: true, force: true })
  rmSync(goOut, { recursive: true, force: true })
  const gh =
    overrides.gh ??
    (async (args: string[]): Promise<void> => {
      await run('gh', args, { env: process.env })
    })
  // The GitHub repository: --repo, or the checkout's package.json.
  const publishTo = value('--repo') ?? releasesRepository(pkg)
  if (tag != null && publishTo == null)
    throw new Error(
      'Name the GitHub repository to publish to with --repo owner/name, or in package.json',
    )
  if (tag != null && publishTo != null) {
    await gh(releaseCreateArgs(tag, publishTo, version, files, prerelease))
    console.log(`Published ${tag}${prerelease ? ' as a prerelease' : ''}`)
  }
  return 0
}
