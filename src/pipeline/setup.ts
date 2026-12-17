import type { ChildProcess } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { baseEnvironment } from '../builder/config.js'
import {
  CommandFailure,
  Execution,
  processSnapshot,
  type MaskedLog,
  type ProcessIdentity,
} from '../builder/execution.js'
import { noSymlinks } from '../config.js'
import { limits, type SetupContext } from './graph.js'
import type { ProbeResult, SetupProbe } from './assignment.js'

export const runnerPath = fileURLToPath(new URL('./runner.js', import.meta.url))

/** The environment every runner starts from: no secret, file or token, ever. */
export function runnerEnvironment(): Record<string, string> {
  const env = baseEnvironment() as Record<string, string>
  // Masonfile code never reaches the operator's SSH agent.
  delete env.SSH_AUTH_SOCK
  // Lets a coverage run measure the runner; it is a directory path, not a secret.
  if (process.env.NODE_V8_COVERAGE != null)
    env.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE
  return env
}

/** How long a runner has to exit after it reported, before the worker stops it. */
export const RUNNER_EXIT_GRACE_MS = 5000

/**
 * Kills `runner`, which has reported what the worker needs, if it is still
 * running `graceMs` later: its exit can hang for good (see finish in
 * worker/gitProxy.ts), or a Masonfile can keep it open. Returns a function
 * that calls this off.
 */
export function stopLingering(
  runner: ChildProcess,
  graceMs: number,
  log: Pick<MaskedLog, 'write'>,
  message: string,
): () => void {
  if (runner.exitCode != null || runner.signalCode != null)
    return () => undefined
  const timer = setTimeout(() => {
    log.write(message)
    runner.kill('SIGKILL')
  }, graceMs)
  runner.once('exit', () => clearTimeout(timer))
  return () => clearTimeout(timer)
}

export class SetupFailed extends Error {}

export interface SetupOptions {
  /** Absolute path of the Masonfile inside the checkout. */
  masonfile: string
  checkout: string
  context: SetupContext
  /** Private directory for the result file. */
  scratch: string
  log: Pick<MaskedLog, 'write'>
  timeoutSeconds?: number
  signal?: AbortSignal
  inspect?: () => ProcessIdentity[]
  /** How long the runner has to exit once it recorded the graph; `RUNNER_EXIT_GRACE_MS` by default. */
  exitGraceMs?: number
  /** The branches and app IDs to probe after recording the graph. */
  probe?: SetupProbe
  /** The probe's budget; `PROBE_BUDGET_MS` (20 s) by default, and never past the setup's own timeout. */
  probeBudgetMs?: number
}

/** What a setup run recorded: its graph, unvalidated, and its probe's result when it wrote one. */
export interface SetupOutcome {
  graph: unknown
  probe?: ProbeResult
}

/** The branch probe's file, as the runner wrote it; undefined when it wrote none or no valid one. */
function readProbe(file: string): ProbeResult | undefined {
  try {
    noSymlinks(file)
    if (!lstatSync(file).isFile() || lstatSync(file).size > limits.graphBytes)
      return undefined
    return JSON.parse(readFileSync(file, 'utf8')) as ProbeResult
  } catch {
    return undefined
  }
}

/**
 * Runs `setup` in the checkout with no secrets and returns the graph it
 * recorded, unvalidated: the master validates it with `validateGraph`.
 * The run is contained by the guardian, so nothing it starts survives it.
 */
export async function runSetup(options: SetupOptions): Promise<unknown> {
  return (await runSetupProbed(options)).graph
}

/**
 * `runSetup`, with the branch probe's result beside the graph: the probe is
 * passed as `MASON_SETUP_PROBE`, and the runner writes what it found to
 * `MASON_PROBE_FILE`. A probe that wrote nothing readable yields none; it
 * never fails the setup.
 */
export async function runSetupProbed(
  options: SetupOptions,
): Promise<SetupOutcome> {
  const resultFile = path.join(
    options.scratch,
    `setup-${process.pid}-${Date.now()}.json`,
  )
  const probeFile = `${resultFile.slice(0, -'.json'.length)}-probe.json`
  let tail = ''
  const log = {
    write: (text: string): void => {
      tail = (tail + text).slice(-4000)
      options.log.write(text)
    },
  }
  const execution = new Execution(log, options.inspect ?? processSnapshot)
  let stopped: string | undefined
  const stop = (why: string) => (): void => {
    stopped ??= why
    void execution.stop()
  }
  const timeoutMs = (options.timeoutSeconds ?? 300) * 1000
  // The probe runs inside the setup's time, so it ends before this does.
  const deadline = Date.now() + timeoutMs
  const timer = setTimeout(stop('Setup timed out'), timeoutMs)
  const cancel = stop('Setup cancelled')
  options.signal?.addEventListener('abort', cancel, { once: true })
  let recorded = false
  let lingering: (() => void) | undefined
  try {
    await execution
      .run(
        process.execPath,
        [runnerPath, 'setup', options.masonfile],
        options.checkout,
        {
          ...runnerEnvironment(),
          MASON_RESULT_FILE: resultFile,
          MASON_SETUP_CONTEXT: JSON.stringify(options.context),
          ...(options.probe == null
            ? {}
            : {
                MASON_SETUP_PROBE: JSON.stringify(options.probe),
                MASON_PROBE_FILE: probeFile,
                MASON_SETUP_DEADLINE: String(deadline),
                ...(options.probeBudgetMs == null
                  ? {}
                  : { MASON_PROBE_BUDGET_MS: String(options.probeBudgetMs) }),
              }),
        },
        false,
        (runner) => {
          runner.on('message', (message: { setup?: unknown } | null) => {
            if (message?.setup !== 'recorded' || recorded) return
            recorded = true
            // The graph is in: the runner's exit is bounded by the grace below, not the timeout.
            clearTimeout(timer)
            lingering = stopLingering(
              runner,
              options.exitGraceMs ?? RUNNER_EXIT_GRACE_MS,
              log,
              'Setup recorded its graph, but its runner did not exit; stopping it.\n',
            )
          })
        },
      )
      .catch((error: unknown) => {
        // A runner stopped after it recorded the graph still recorded it.
        if (!recorded || stopped != null) throw error
      })
    noSymlinks(resultFile)
    if (
      !lstatSync(resultFile).isFile() ||
      lstatSync(resultFile).size > limits.graphBytes
    )
      throw new SetupFailed('Setup returned an invalid graph file')
    const graph = JSON.parse(readFileSync(resultFile, 'utf8')) as unknown
    const probe =
      options.probe == null || !existsSync(probeFile)
        ? undefined
        : readProbe(probeFile)
    return { graph, ...(probe == null ? {} : { probe }) }
  } catch (error) {
    if (stopped != null) throw new SetupFailed(stopped)
    if (error instanceof CommandFailure || error instanceof SyntaxError)
      throw new SetupFailed(
        `Setup failed: ${tail.trim().split('\n').slice(-5).join('\n')}`,
      )
    throw error
  } finally {
    clearTimeout(timer)
    lingering?.()
    options.signal?.removeEventListener('abort', cancel)
    await execution.stop()
    if (existsSync(resultFile)) rmSync(resultFile, { force: true })
    rmSync(probeFile, { recursive: true, force: true })
  }
}
