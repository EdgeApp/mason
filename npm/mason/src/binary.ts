// Locating the mason Go binary.
//
// Order: $MASON_CLI_BIN → the binary bundled in this package,
// bin/mason-<platform>-<arch> → `mason` on $PATH. Nothing is downloaded at
// install time.

import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import * as path from 'node:path'

import { MasonError } from './errors.js'
import { ENV_BIN } from './runfiles.js'

/** This package's own name, resolved to find its bundled binaries. */
export const PACKAGE_NAME = '@edge.app/mason'

/**
 * The platforms whose mason this package bundles, as
 * bin/mason-<platform>-<arch>. Node's process.arch names, so x64 rather
 * than Go's amd64.
 */
export const BUNDLED_TARGETS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
] as const

export function target(): string {
  return `${process.platform}-${process.arch}`
}

/** realpath, or the path itself when it cannot be resolved. */
function realPath(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK)
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/** The binary bundled for this platform, or undefined when there is none. */
export function bundledBinary(name = 'mason'): string | undefined {
  if (!(BUNDLED_TARGETS as readonly string[]).includes(target()))
    return undefined
  const pkg = PACKAGE_NAME
  // Resolve the package's own manifest (its exports list ./package.json),
  // first from the entry script, then from the cwd. The entry comes first so
  // a global `mason` run inside a project that installs another version
  // runs its own binary, and a script runs the copy its own imports load;
  // the cwd covers a REPL or `node -e`. Inside the package Node's
  // self-reference finds it, so `npm link` and monorepos work too.
  //
  // The entry has to be the real path: `npm i -g` and `npx` run bin/ through
  // a symlink outside the package (…/bin/mason → …/lib/node_modules/
  // @edge.app/mason/bin/mason.js), and resolving from the link's own
  // directory never reaches the package.
  const entry = process.argv[1]
  const roots: string[] = []
  if (entry != null) roots.push(path.dirname(realPath(path.resolve(entry))))
  roots.push(process.cwd())
  for (const from of roots) {
    try {
      const resolver = createRequire(path.join(from, 'noop.js'))
      const manifest = resolver.resolve(`${pkg}/package.json`)
      const bin = path.join(
        path.dirname(manifest),
        'bin',
        `${name}-${target()}`,
      )
      if (isExecutable(bin)) return bin
    } catch {
      // not here
    }
  }
  return undefined
}

/**
 * Whether a file is an npm launcher of this package, bin/mason.js, rather
 * than a mason binary: running one from another would start the other again.
 */
function isLauncher(p: string): boolean {
  const real = realPath(p)
  return (
    path.basename(real) === 'mason.js' &&
    path.basename(path.dirname(real)) === 'bin'
  )
}

/**
 * First `mason` on $PATH that is a binary, or undefined. The running script
 * and every other copy's bin/mason.js are passed over: on a platform with
 * no bundled binary, a project's launcher and a global one would otherwise
 * start each other without end.
 */
export function pathBinary(name = 'mason'): string | undefined {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const p = path.join(dir, name)
    if (
      isExecutable(p) &&
      !isLauncher(p) &&
      (!process.argv[1] || realPath(p) !== realPath(process.argv[1]))
    )
      return p
  }
  return undefined
}

/**
 * Absolute path of the binary to run. Throws DAEMON_UNAVAILABLE with an
 * actionable message when none can be found.
 */
export function binaryPath(explicit?: string): string {
  return resolveBinary('mason', ENV_BIN, explicit)
}

function resolveBinary(
  name: string,
  envName: string,
  explicit?: string,
): string {
  const chosen = explicit || process.env[envName]
  if (chosen) {
    if (!isExecutable(chosen)) {
      throw MasonError.of(
        'DAEMON_UNAVAILABLE',
        `${explicit ? 'bin' : envName} ${chosen} is not an executable file`,
      )
    }
    return chosen
  }
  const bundled = bundledBinary(name)
  if (bundled) return bundled
  const onPath = pathBinary(name)
  if (onPath) return onPath
  const bundles = (BUNDLED_TARGETS as readonly string[]).includes(target())
  throw MasonError.of(
    'DAEMON_UNAVAILABLE',
    bundles
      ? `${name} binary not found: ${PACKAGE_NAME}'s bin/${name}-${target()} is missing or not executable; ` +
          `reinstall ${PACKAGE_NAME}, put ${name} on PATH, or set ${envName}`
      : `${PACKAGE_NAME} bundles ${name} for ${BUNDLED_TARGETS.join(', ')} only, not ${target()}; ` +
          `build it from source (go build -o ${name} ./cmd/${name}) and set ${envName} or put it on PATH`,
  )
}
