import { execFile } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { libFilter, platforms, type ReleasePlatform } from './build.js'
import { copyDrivers, goBuild, goTarget, type ExecFile } from './goBuild.js'

/** The npm scope every Mason package is published under. */
export const npmScope = '@edge.app'

export interface NpmPackOptions {
  /** The Mason repository. */
  repo: string
  /** Stages into `<out>/stage/<package>` and packs into `<out>/npm`. */
  out: string
  /** The version stamped into every package; the root package.json's by default. */
  version?: string
  /** The platform packages to make; all four by default. */
  platforms?: readonly ReleasePlatform[]
  /**
   * The Go binaries, laid out as `goBuild` writes them; built from `engine/`
   * into `<out>/go` when omitted.
   */
  binaries?: string
  log?: (text: string) => void
  /** Runs npm (and go, through `goBuild`); `child_process.execFile` by default. */
  execFile?: ExecFile
}

type Manifest = Record<string, unknown> & {
  name: string
  version: string
  files?: string[]
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

const readManifest = (file: string): Manifest =>
  JSON.parse(readFileSync(file, 'utf8')) as Manifest

const writeManifest = (dir: string, manifest: Manifest): void =>
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(manifest, null, 2) + '\n',
  )

/** The npm `os` and `cpu` of a release platform (`darwin-x64` is darwin, x64). */
export function npmTarget(platform: ReleasePlatform): {
  os: string
  cpu: string
} {
  const [os, cpu] = platform.split('-') as [string, string]
  return { os, cpu }
}

/**
 * Copies a package's `files` entries (a file, a directory, or `dir/*.ext`)
 * from `from` into `to`, with `filter` deciding what of a directory goes.
 */
function copyFiles(
  from: string,
  to: string,
  files: readonly string[],
  filter: (entry: string, source: string) => boolean = () => true,
): void {
  for (const entry of files) {
    const clean = entry.replace(/\/$/, '')
    const star = /^(.*)\/\*(\.[\w.]+)$/.exec(clean)
    if (star != null) {
      const dir = path.join(from, star[1]!)
      mkdirSync(path.join(to, star[1]!), { recursive: true })
      for (const name of readdirSync(dir))
        if (name.endsWith(star[2]!))
          copyFileSync(path.join(dir, name), path.join(to, star[1]!, name))
      continue
    }
    const source = path.join(from, clean)
    if (!existsSync(source))
      throw new Error(`${source} is missing: build the package first`)
    cpSync(source, path.join(to, clean), {
      recursive: true,
      filter: (file) => filter(clean, file),
    })
  }
}

/**
 * One version everywhere: the package's own, and every `@edge.app`
 * dependency's, which in the tracked sources is a `file:` spec. Scripts and
 * development dependencies go, so `npm pack` runs nothing.
 */
export function stamp(manifest: Manifest, version: string): Manifest {
  const pin = (
    deps: Record<string, string> | undefined,
  ): Record<string, string> | undefined => {
    if (deps == null) return undefined
    const out: Record<string, string> = {}
    for (const [name, spec] of Object.entries(deps)) {
      if (spec.startsWith('file:') && !name.startsWith(`${npmScope}/`))
        throw new Error(
          `${manifest.name} depends on ${name} as ${spec}: only ${npmScope} packages may be file: specs`,
        )
      out[name] = name.startsWith(`${npmScope}/`) ? version : spec
    }
    return out
  }
  const { scripts, devDependencies, ...rest } = manifest
  void scripts
  void devDependencies
  const stamped: Manifest = { ...rest, version }
  const dependencies = pin(manifest.dependencies)
  const optional = pin(manifest.optionalDependencies)
  if (dependencies == null) delete stamped.dependencies
  else stamped.dependencies = dependencies
  if (optional == null) delete stamped.optionalDependencies
  else stamped.optionalDependencies = optional
  return stamped
}

/**
 * Builds, stages and packs Mason's npm packages, publishing nothing:
 * `@edge.app/mason-types` (types/mason), `@edge.app/mason-cli`
 * (npm/mason-cli), `@edge.app/mason` (npm/mason, with the root's `lib/`),
 * and for each platform `@edge.app/mason-cli-<platform>` (`bin/mason`) and
 * `@edge.app/mason-<platform>` (`bin/mason-engine`), each with `drivers/`.
 *
 * 1. Each package is built in place, where its `node_modules` and `file:`
 *    specs resolve: types/mason, then npm/mason-cli, then the root
 *    (`npm ci`, `npm run build`). Their outputs are ignored directories.
 * 2. Each package's `files` are copied into `<out>/stage/<package>`, and the
 *    platform packages are made there from the Go binaries.
 * 3. One version is stamped into every staged package.json, dependencies
 *    between the packages included, and their scripts dropped.
 * 4. `npm pack --ignore-scripts` packs each into `<out>/npm`.
 *
 * Returns the tarballs, main packages first.
 */
export async function npmPack(options: NpmPackOptions): Promise<string[]> {
  const exec = options.execFile ?? promisify(execFile)
  const log = options.log ?? ((): void => undefined)
  const repo = options.repo
  const root = readManifest(path.join(repo, 'package.json'))
  const version = options.version ?? root.version
  if (!semver.test(version))
    throw new Error(`${version} is not a semver version`)
  const chosen = options.platforms ?? platforms
  const out = path.resolve(options.out)
  const stage = path.join(out, 'stage')
  const packs = path.join(out, 'npm')
  rmSync(stage, { recursive: true, force: true })
  rmSync(packs, { recursive: true, force: true })
  mkdirSync(stage, { recursive: true })
  mkdirSync(packs, { recursive: true })

  const npm = async (cwd: string, args: string[]): Promise<string> => {
    const where = path.relative(repo, cwd)
    log(
      `$ (cd ${where.startsWith('..') ? cwd : where || '.'} && npm ${args.join(' ')})\n`,
    )
    try {
      return (
        await exec('npm', args, {
          cwd,
          env: process.env,
          maxBuffer: 64 * 1024 * 1024,
        })
      ).stdout
    } catch (error) {
      const detail = (error as { stderr?: string }).stderr?.trim()
      throw new Error(
        `npm ${args.join(' ')} in ${cwd} failed: ${detail || (error as Error).message}`,
      )
    }
  }

  // 1. Build in place, dependencies first.
  const types = path.join(repo, 'types', 'mason')
  const cli = path.join(repo, 'npm', 'mason-cli')
  for (const dir of [types, cli, repo]) {
    await npm(dir, ['ci', '--no-audit', '--no-fund'])
    await npm(dir, ['run', 'build'])
  }
  const binaries =
    options.binaries ??
    (await goBuild({
      repo,
      version,
      out: path.join(out, 'go'),
      platforms: chosen,
      log,
      ...(options.execFile == null ? {} : { execFile: options.execFile }),
    }))

  // 2. Stage the built output, never sources or node_modules.
  const legal = (dir: string): void => {
    for (const name of ['LICENSE', 'NOTICE'])
      copyFileSync(path.join(repo, name), path.join(dir, name))
  }
  const staged: { dir: string; manifest: Manifest }[] = []
  const main = (
    name: string,
    from: string,
    manifest: Manifest,
    filter?: (entry: string, source: string) => boolean,
  ): Manifest => {
    const dir = path.join(stage, name)
    mkdirSync(dir, { recursive: true })
    copyFiles(from, dir, manifest.files ?? [], filter)
    legal(dir)
    staged.push({ dir, manifest })
    return manifest
  }
  main('mason-types', types, readManifest(path.join(types, 'package.json')))
  const cliManifest = main(
    'mason-cli',
    cli,
    readManifest(path.join(cli, 'package.json')),
  )
  const lib = path.join(repo, 'lib')
  const keepLib = libFilter(lib)
  const serviceManifest = main(
    'mason',
    repo,
    readManifest(path.join(repo, 'npm', 'mason', 'package.json')),
    (entry, source) => entry !== 'lib' || keepLib(source),
  )
  // Its own launchers sit beside its manifest: npm links only an installed
  // package's own bins, so its mason runs mason-cli's.
  cpSync(
    path.join(repo, 'npm', 'mason', 'bin'),
    path.join(stage, 'mason', 'bin'),
    { recursive: true },
  )
  serviceManifest.files = [...(serviceManifest.files ?? []), 'bin/']
  // The service runs on the root's runtime dependencies.
  serviceManifest.dependencies = {
    ...root.dependencies,
    ...serviceManifest.dependencies,
  }
  const platform = (
    name: string,
    target: ReleasePlatform,
    command: string,
    description: string,
  ): string => {
    const dir = path.join(stage, `${name}-${target}`)
    mkdirSync(path.join(dir, 'bin'), { recursive: true })
    const from = path.join(binaries, target, command)
    if (!existsSync(from))
      throw new Error(`${binaries} has no ${target} ${command}`)
    copyFileSync(from, path.join(dir, 'bin', command))
    chmodSync(path.join(dir, 'bin', command), 0o755)
    copyDrivers(path.join(binaries, 'drivers'), path.join(dir, 'drivers'))
    legal(dir)
    const packageName = `${npmScope}/${name}-${target}`
    staged.push({
      dir,
      manifest: {
        name: packageName,
        version,
        description,
        license: root.license,
        repository: root.repository,
        os: [npmTarget(target).os],
        cpu: [npmTarget(target).cpu],
        preferUnplugged: true,
        files: ['bin/', 'drivers/', 'LICENSE', 'NOTICE'],
      },
    })
    return packageName
  }
  cliManifest.optionalDependencies = {}
  serviceManifest.optionalDependencies = {}
  for (const target of chosen) {
    const { GOOS, GOARCH } = goTarget(target)
    cliManifest.optionalDependencies[
      platform(
        'mason-cli',
        target,
        'mason',
        `The mason command line for ${GOOS}/${GOARCH}`,
      )
    ] = version
    serviceManifest.optionalDependencies[
      platform(
        'mason',
        target,
        'mason-engine',
        `Mason's device engine, mason-engine, for ${GOOS}/${GOARCH}`,
      )
    ] = version
  }

  // 3. Stamp, and 4. pack.
  const tarballs: string[] = []
  for (const { dir, manifest } of staged) {
    writeManifest(dir, stamp(manifest, version))
    const printed = await npm(dir, [
      'pack',
      '--ignore-scripts',
      '--json',
      '--pack-destination',
      packs,
    ])
    const [result] = JSON.parse(printed) as { filename: string }[]
    tarballs.push(path.join(packs, result!.filename))
    log(`Packed ${result!.filename}\n`)
  }
  return tarballs
}

/** `scripts/pack-npm.ts --out <dir> [--version v] [--platform p,…] [--binaries <dir>]`. */
export async function npmPackMain(
  argv: string[],
  repo: string,
  pack: (options: NpmPackOptions) => Promise<string[]> = npmPack,
): Promise<number> {
  const value = (flag: string): string | undefined => {
    const i = argv.indexOf(flag)
    return i < 0 ? undefined : argv[i + 1]
  }
  const out = value('--out')
  if (out == null) {
    console.error(
      'Usage: npm run pack:npm -- --out <dir> [--version <v>] [--platform <p>,…] [--binaries <dir>]',
    )
    return 2
  }
  const chosen = argv
    .flatMap((arg, i) => (arg === '--platform' ? [argv[i + 1] ?? ''] : []))
    .flatMap((list) => list.split(','))
    .filter((name) => name !== '') as ReleasePlatform[]
  for (const name of chosen)
    if (!platforms.includes(name)) throw new Error(`Unknown platform ${name}`)
  const version = value('--version')
  const binaries = value('--binaries')
  const tarballs = await pack({
    repo,
    out,
    ...(version == null ? {} : { version }),
    ...(chosen.length === 0 ? {} : { platforms: chosen }),
    ...(binaries == null ? {} : { binaries: path.resolve(binaries) }),
    log: (text) => process.stdout.write(text),
  })
  console.log(
    `${tarballs.length} packages in ${path.join(path.resolve(out), 'npm')}`,
  )
  return 0
}
