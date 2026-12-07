// The node's adb: where it is (the setting, Mason's own Android SDK,
// ANDROID_HOME or ANDROID_SDK_ROOT, masond's own PATH, else the PATH a
// login shell sets up),
// the adb server listening on the node's adb port when it is another adb's,
// and a restart of that server.
import { execFile } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import type { AdbSource } from '../shared/api/testDevices.js'

/** How long the login shell has to say where adb is. */
export const LOGIN_SHELL_MS = 5000
/** adb's own default server port. */
export const ADB_PORT = 5037
/** How long each of `adb kill-server` and `adb start-server` may take. */
export const ADB_SERVER_STEP_MS = 20_000

/** Runs a program to its end: its standard output, and its exit code (null when it was killed). */
export type AdbRun = (
  file: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<{ stdout: string; code: number | null }>

/** `execFile` with a timeout; a failure to start is exit code 127, a timeout or signal null. */
export const runProgram: AdbRun = async (file, args, options = {}) =>
  await new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
        ...(options.env == null ? {} : { env: options.env }),
        ...(options.timeoutMs == null
          ? {}
          : { timeout: options.timeoutMs, killSignal: 'SIGKILL' }),
      },
      (error, stdout) => {
        if (error == null) {
          resolve({ stdout, code: 0 })
          return
        }
        const failure = error as NodeJS.ErrnoException & {
          code?: unknown
          killed?: boolean
          signal?: string | null
        }
        resolve({
          stdout: stdout ?? '',
          code:
            failure.killed === true || failure.signal != null
              ? null
              : typeof failure.code === 'number'
                ? failure.code
                : 127,
        })
      },
    )
  })

/** Where adb was found, and by which rule. */
export interface ResolvedAdb {
  path?: string
  source: AdbSource
  /** The setting's adb when it is not an executable file: what is wrong with it. */
  error?: string
}

/** An executable regular file. */
function executable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Whether a path is a directory. */
function directory(file: string): boolean {
  try {
    return statSync(file).isDirectory()
  } catch {
    return false
  }
}

/**
 * Mason's own Android SDKs' adb, in order: a co-worker's
 * (`<data>/worker/tools`), then a worker's or host's (`<data>/tools`).
 */
export function masonSdkAdbs(dataDir: string): string[] {
  return ['worker/tools', 'tools'].map((tools) =>
    path.join(dataDir, tools, 'android', 'sdk', 'platform-tools', 'adb'),
  )
}

/** The adb on a `PATH`, if any. */
export function adbOnPath(pathValue: string | undefined): string | undefined {
  for (const dir of (pathValue ?? '').split(path.delimiter)) {
    if (dir === '' || !path.isAbsolute(dir)) continue
    const candidate = path.join(dir, 'adb')
    if (executable(candidate)) return candidate
  }
  return undefined
}

/**
 * adb by the rules that need no other program: the setting (a file or
 * its directory, as given: it wins whenever set, and says so when it
 * names no executable file), Mason's own SDK, then
 * `ANDROID_HOME` and `ANDROID_SDK_ROOT`, then masond's own `PATH`.
 * Undefined when only the login shell may still know.
 */
export function resolveLocalAdb(input: {
  setting?: string | undefined
  dataDir: string
  env: NodeJS.ProcessEnv
}): ResolvedAdb | undefined {
  const setting = input.setting?.trim()
  if (setting != null && setting !== '') {
    const file =
      setting.endsWith('/') || directory(setting)
        ? path.join(setting, 'adb')
        : setting
    return executable(file)
      ? { path: file, source: 'setting' }
      : {
          path: file,
          source: 'setting',
          error: `The adb path ${file} is not an executable file: Android phones can't be found`,
        }
  }
  for (const candidate of masonSdkAdbs(input.dataDir))
    if (executable(candidate)) return { path: candidate, source: 'mason' }
  for (const name of ['ANDROID_HOME', 'ANDROID_SDK_ROOT'] as const) {
    const root = input.env[name]
    if (root == null || root === '') continue
    const candidate = path.join(root, 'platform-tools', 'adb')
    if (executable(candidate)) return { path: candidate, source: 'androidHome' }
  }
  const onPath = adbOnPath(input.env.PATH)
  return onPath == null ? undefined : { path: onPath, source: 'masond-path' }
}

/**
 * `$SHELL -l -c 'command -v adb'`: the adb a login shell's `PATH` finds
 * (Homebrew's, set up in a profile a launchd service never reads). An adb
 * it finds is remembered while it stays executable; none (a shell that
 * answers nothing usable within `LOGIN_SHELL_MS`, or no `SHELL`) is asked
 * again at the next lookup, so an adb installed since is found. Lookups
 * at once share one ask.
 */
export class LoginShellAdb {
  private found: string | undefined
  private asking: Promise<string | undefined> | undefined
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly run: AdbRun = runProgram,
    private readonly timeoutMs = LOGIN_SHELL_MS,
  ) {}

  async lookup(): Promise<string | undefined> {
    if (this.found != null && executable(this.found)) return this.found
    this.found = undefined
    if (this.asking == null) {
      const asking = this.ask().finally(() => {
        if (this.asking === asking) this.asking = undefined
      })
      this.asking = asking
    }
    const found = await this.asking
    if (found != null) this.found = found
    return found
  }

  private async ask(): Promise<string | undefined> {
    const shell = this.env.SHELL
    if (shell == null || !path.isAbsolute(shell)) return undefined
    const { stdout, code } = await this.run(
      shell,
      ['-l', '-c', 'command -v adb'],
      { env: this.env, timeoutMs: this.timeoutMs },
    )
    if (code !== 0) return undefined
    // A profile may print its own lines first: the last absolute one is adb.
    const found = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => path.isAbsolute(line))
      .pop()
    return found != null && executable(found) ? found : undefined
  }
}

/** adb by every rule, in order: the local ones, then the login shell's `PATH`; else none. */
export async function resolveAdb(input: {
  setting?: string | undefined
  dataDir: string
  env: NodeJS.ProcessEnv
  loginShell: () => Promise<string | undefined>
}): Promise<ResolvedAdb> {
  const local = resolveLocalAdb(input)
  if (local != null) return local
  const found = await input.loginShell()
  return found == null ? { source: 'none' } : { path: found, source: 'path' }
}

/** The adb server port masond's environment names (`ANDROID_ADB_SERVER_PORT`), else 5037. */
export function adbPort(env: NodeJS.ProcessEnv): number {
  const port = Number(env.ANDROID_ADB_SERVER_PORT)
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : ADB_PORT
}

const realPath = (file: string): string => {
  try {
    return realpathSync(file)
  } catch {
    return path.resolve(file)
  }
}

/** The lines of `lsof -F` output that start with `field`, without it. */
const fields = (stdout: string, field: string): string[] =>
  stdout
    .split('\n')
    .filter((line) => line.startsWith(field))
    .map((line) => line.slice(1))

/**
 * The adb server listening on the adb port when its program is not this
 * node's adb (by real path): `{pid, path}`. Nothing listening, a listener
 * that is this adb, or no `lsof` answer, is undefined.
 */
export async function foreignServer(
  adb: string,
  run: AdbRun,
  port = ADB_PORT,
): Promise<{ pid: number; path: string } | undefined> {
  const listening = await run('lsof', [
    '-nP',
    `-iTCP:${port}`,
    '-sTCP:LISTEN',
    '-Fp',
  ])
  if (listening.code !== 0) return undefined
  const pid = Number(fields(listening.stdout, 'p')[0])
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  const files = await run('lsof', ['-p', String(pid), '-a', '-d', 'txt', '-Fn'])
  if (files.code !== 0) return undefined
  const program = fields(files.stdout, 'n')[0]
  if (program == null || program === '') return undefined
  if (realPath(program) === realPath(adb)) return undefined
  return { pid, path: program }
}

/**
 * `<adb> kill-server`, then `<adb> start-server`, each within
 * `ADB_SERVER_STEP_MS` and both by `deadline` (epoch ms) when given; a
 * start that fails, or no time left for it, rejects.
 */
export async function restartServer(
  adb: string,
  run: AdbRun,
  env?: NodeJS.ProcessEnv,
  deadline = Infinity,
): Promise<void> {
  const options = (): { env?: NodeJS.ProcessEnv; timeoutMs: number } => {
    const left = Math.min(ADB_SERVER_STEP_MS, deadline - Date.now())
    if (left <= 0) throw new Error(`${adb} did not restart its server in time`)
    return { ...(env == null ? {} : { env }), timeoutMs: left }
  }
  await run(adb, ['kill-server'], options())
  const started = await run(adb, ['start-server'], options())
  if (started.code !== 0)
    throw new Error(
      `${adb} start-server failed (${started.code == null ? 'timed out' : `exit ${started.code}`})`,
    )
}

/** The opening of every no-adb error. */
export const NO_ADB = "No adb on this node: Android phones can't be found."

/**
 * The no-adb error, with what to do: accept the node type's licences
 * and/or install Java (then Mason installs platform-tools itself), or set
 * the adb path; after an install that failed, its failure. A node with
 * no node type (a master's own engine without a worker beside it) has no
 * licences to accept: only the adb path.
 */
export function noAdbError(input: {
  licencesAccepted: boolean
  nodeType?: string | undefined
  java: boolean
  installError?: string | undefined
}): string {
  if (input.installError != null)
    return `${NO_ADB} Installing Android platform-tools failed: ${input.installError}`
  if (input.nodeType == null || input.nodeType === '')
    return `${NO_ADB} Set the adb path.`
  const steps: string[] = []
  if (!input.licencesAccepted)
    steps.push(
      `Accept the Android SDK licences for node type ${input.nodeType} in Settings → Node types`,
    )
  if (!input.java)
    steps.push(
      steps.length === 0
        ? "Install Java (a stage's tools.java)"
        : "install Java (a stage's tools.java)",
    )
  return steps.length === 0
    ? `${NO_ADB} Set the adb path.`
    : `${NO_ADB} ${steps.join(' and ')}, or set the adb path.`
}
