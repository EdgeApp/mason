import { execFile } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ReleasePlatform } from './build.js'

/** The Go programs a release and the npm platform packages carry. */
export const goCommands = ['mason', 'mason-engine'] as const

/** Runs a program; `child_process.execFile`, or a recorder in tests. */
export type ExecFile = (
  file: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>

export interface GoBuildOptions {
  /** The Mason repository: `engine/` holds the Go module. */
  repo: string
  /** Mason's version, stamped into `mason --version`. */
  version: string
  /** Where the binaries go: `<out>/<platform>/<command>`, and `<out>/drivers`. */
  out: string
  platforms: readonly ReleasePlatform[]
  /** The programs to build; `goCommands` by default. */
  commands?: readonly (typeof goCommands)[number][]
  log?: (text: string) => void
  execFile?: ExecFile
  /** The build date stamped into the binaries. */
  now?: () => Date
}

const goPackage = 'github.com/devicelab-dev/maestro-runner/pkg'

/** GOOS and GOARCH of a release platform (`darwin-x64` is darwin/amd64). */
export function goTarget(platform: ReleasePlatform): {
  GOOS: string
  GOARCH: string
} {
  const [os, arch] = platform.split('-') as [string, string]
  return { GOOS: os, GOARCH: arch === 'x64' ? 'amd64' : arch }
}

/** The engine's own version, as the root Makefile reads it from version.go. */
export function engineVersion(repo: string): string {
  const source = readFileSync(
    path.join(repo, 'engine', 'pkg', 'version', 'version.go'),
    'utf8',
  )
  const match = /^\s*Version\s*=\s*"(.*)"/m.exec(source)
  if (match == null)
    throw new Error('engine/pkg/version/version.go names no Version')
  return match[1]!
}

/**
 * Cross-builds `mason` and `mason-engine` for each platform with CGO off,
 * `-trimpath` and the engine Makefile's ldflags (the engine's version,
 * commit and build date, and Mason's version), into
 * `<out>/<platform>/<command>`, and copies the engine's drivers, without
 * the Go file that embeds them, into `<out>/drivers`. A binary resolves
 * its drivers from the `drivers/` beside its `bin/`.
 */
export async function goBuild(options: GoBuildOptions): Promise<string> {
  const exec = options.execFile ?? promisify(execFile)
  const log = options.log ?? ((): void => undefined)
  const engine = path.join(options.repo, 'engine')
  let commit = 'none'
  try {
    commit =
      (
        await exec('git', ['rev-parse', '--short', 'HEAD'], {
          cwd: options.repo,
        })
      ).stdout.trim() || 'none'
  } catch {}
  const date = (options.now ?? ((): Date => new Date()))()
    .toISOString()
    .replace(/\.\d+Z$/, 'Z')
  const ldflags = [
    // No symbol table or DWARF, as .goreleaser.yml builds: panics still
    // print their stacks, and the binaries are a third smaller.
    '-s -w',
    `-X ${goPackage}/version.Version=${engineVersion(options.repo)}`,
    `-X ${goPackage}/version.Commit=${commit}`,
    `-X ${goPackage}/version.BuildDate=${date}`,
    `-X ${goPackage}/mason.Version=${options.version}`,
  ].join(' ')
  rmSync(options.out, { recursive: true, force: true })
  for (const platform of options.platforms) {
    const dir = path.join(options.out, platform)
    mkdirSync(dir, { recursive: true })
    for (const command of options.commands ?? goCommands) {
      log(`$ go build ${command} for ${platform}\n`)
      try {
        await exec(
          'go',
          [
            'build',
            '-trimpath',
            '-ldflags',
            ldflags,
            '-o',
            path.join(dir, command),
            `./cmd/${command}`,
          ],
          {
            cwd: engine,
            env: { ...process.env, ...goTarget(platform), CGO_ENABLED: '0' },
            maxBuffer: 64 * 1024 * 1024,
          },
        )
      } catch (error) {
        const detail = (error as { stderr?: string }).stderr?.trim()
        throw new Error(
          `go build of ${command} for ${platform} failed: ${detail || (error as Error).message}`,
        )
      }
    }
  }
  copyDrivers(path.join(engine, 'drivers'), path.join(options.out, 'drivers'))
  return options.out
}

/** The engine's drivers without `embed.go`, which only the Go build reads. */
export function copyDrivers(from: string, to: string): void {
  cpSync(from, to, {
    recursive: true,
    filter: (source) => path.basename(source) !== 'embed.go',
  })
}
