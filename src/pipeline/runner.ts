/**
 * The process a worker starts to run Masonfile code: `runner.js setup
 * <masonfile>` records the graph to `MASON_RESULT_FILE`; `runner.js stage`
 * receives its snapshot over the IPC channel and calls one stage function.
 * Node's type stripping loads `Masonfile.ts`, erasing `import type`, so no
 * package needs to be installed in the checkout.
 */
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  createContext,
  type ContextResult,
  type StageSnapshot,
} from './context.js'
import {
  GraphError,
  Recorder,
  limits,
  type Graph,
  type SetupContext,
} from './graph.js'
import type { ProbeResult, SetupProbe } from './assignment.js'
import { StepChannel, type Port } from './steps.js'

/** How long a branch probe may evaluate setup, across every branch. */
export const PROBE_BUDGET_MS = 20_000
/** What the probe leaves of the setup's timeout, for the runner to report its graph and exit. */
export const PROBE_EXIT_MARGIN_MS = 1_000

function report(error: unknown): void {
  process.stderr.write(
    error instanceof GraphError || !(error instanceof Error)
      ? `${String(error instanceof Error ? error.message : error)}\n`
      : `${error.stack ?? error.message}\n`,
  )
}

async function load(file: string): Promise<Record<string, unknown>> {
  return (await import(pathToFileURL(file).href)) as Record<string, unknown>
}

/** The app IDs a graph's workflow lists in a stage's (in `stages` or `post`) `publishes` or `buildNumbers`. */
export function workflowApps(graph: Graph, workflow: string): Set<string> {
  const found = graph.workflows.find((entry) => entry.name === workflow)
  return new Set(
    (found == null ? [] : [...found.stages, ...found.post]).flatMap((stage) => [
      ...stage.publishes,
      ...stage.buildNumbers,
    ]),
  )
}

/**
 * Whether a workflow listing `apps` runs for `app`, as the master's check
 * after setup has it: it lists `app`, or it lists no app ID at all.
 */
const runsFor = (apps: Set<string>, app: string): boolean =>
  apps.size === 0 || apps.has(app)

/** One evaluation of setup: the app IDs the workflow then lists, and whether it read `m.app`. */
async function evaluate(
  module: Record<string, unknown>,
  context: SetupContext,
): Promise<{ apps: Set<string>; read: boolean }> {
  const recorder = new Recorder(context, module)
  await (module.setup as (m: unknown) => unknown)(recorder.setup())
  return {
    apps: workflowApps(recorder.graph(), context.workflow),
    read: recorder.appRead,
  }
}

/**
 * Which of `probe.branches` build which of `probe.apps`: setup evaluated once
 * per branch as a request with no app ID and default parameters, and again
 * per app ID only for a branch whose evaluation read `m.app`. A branch
 * whose workflow lists no app ID allows every app ID, as the master's check
 * after setup passes it. A branch whose evaluation throws is left out, and
 * the branches not reached within
 * `budgetMs` are unchecked. An evaluation starts only while more of the
 * budget is left than the longest one so far took, the run's own setup
 * (`evaluationMs`) included: one that runs synchronously cannot be stopped
 * once started. Undefined when the run's own recorded workflow lists no app
 * ID: there is nothing to map. Masonfile output is not logged.
 */
export async function probeBranches(
  module: Record<string, unknown>,
  context: SetupContext,
  recorded: Graph,
  probe: SetupProbe,
  budgetMs = PROBE_BUDGET_MS,
  evaluationMs = 0,
): Promise<ProbeResult | undefined> {
  if (workflowApps(recorded, context.workflow).size === 0) return undefined
  const checked: string[] = []
  const allowed: Record<string, string[]> = Object.fromEntries(
    probe.apps.map((app) => [app, []]),
  )
  const ends = Date.now() + budgetMs
  let longest = evaluationMs
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), budgetMs)
  })
  const within = async (
    branch: string,
    app?: string,
  ): Promise<{ apps: Set<string>; read: boolean } | 'expired' | 'threw'> => {
    // The race below cannot interrupt a synchronous evaluation.
    if (ends - Date.now() <= longest) return 'expired'
    const started = Date.now()
    const result = await Promise.race([
      evaluate(module, {
        workflow: context.workflow,
        branch,
        commit: context.commit,
        trigger: 'request',
        params: {},
        ...(app == null ? {} : { app }),
      }).catch(() => 'threw' as const),
      expired,
    ])
    longest = Math.max(longest, Date.now() - started)
    return result
  }
  const quiet = ['log', 'info', 'warn', 'error', 'debug'] as const
  const saved = quiet.map((name) => console[name])
  for (const name of quiet) console[name] = (): void => undefined
  try {
    branches: for (const branch of probe.branches) {
      const first = await within(branch)
      if (first === 'expired') break
      if (first === 'threw') continue
      const builds = new Set<string>()
      if (first.read)
        for (const app of probe.apps) {
          const again = await within(branch, app)
          if (again === 'expired') break branches
          if (again !== 'threw' && runsFor(again.apps, app)) builds.add(app)
        }
      else
        for (const app of probe.apps)
          if (runsFor(first.apps, app)) builds.add(app)
      checked.push(branch)
      for (const app of probe.apps)
        if (builds.has(app)) allowed[app]!.push(branch)
    }
  } finally {
    clearTimeout(timer)
    quiet.forEach((name, index) => {
      console[name] = saved[index]!
    })
  }
  return { checked, allowed }
}

export async function setupMain(masonfile: string): Promise<number> {
  try {
    const context = JSON.parse(
      process.env.MASON_SETUP_CONTEXT ?? '',
    ) as SetupContext
    const module = await load(masonfile)
    if (typeof module.setup !== 'function')
      throw new GraphError('The Masonfile does not export a setup function')
    const evaluated = Date.now()
    const recorder = new Recorder(context, module)
    await (module.setup as (m: unknown) => unknown)(recorder.setup())
    const graph = recorder.graph()
    // A probe evaluation takes about as long as this one.
    const evaluationMs = Date.now() - evaluated
    writeFileSync(process.env.MASON_RESULT_FILE!, JSON.stringify(graph), {
      mode: 0o600,
      flag: 'wx',
    })
    // A probe that fails leaves the graph as recorded, and the setup succeeds.
    if (
      process.env.MASON_SETUP_PROBE != null &&
      process.env.MASON_PROBE_FILE != null
    )
      try {
        const started = Date.now()
        const probe = JSON.parse(process.env.MASON_SETUP_PROBE) as SetupProbe
        // The probe gets what is left of the setup's timeout, and starts no
        // evaluation that could outlast it, so a setup that recorded its
        // graph in time is never failed by its probe.
        const budget = Math.min(
          Number(process.env.MASON_PROBE_BUDGET_MS ?? PROBE_BUDGET_MS),
          process.env.MASON_SETUP_DEADLINE == null
            ? Infinity
            : Number(process.env.MASON_SETUP_DEADLINE) -
                started -
                PROBE_EXIT_MARGIN_MS,
        )
        const found =
          budget > 0
            ? await probeBranches(
                module,
                context,
                graph,
                probe,
                budget,
                evaluationMs,
              )
            : undefined
        if (found != null) {
          writeFileSync(process.env.MASON_PROBE_FILE, JSON.stringify(found), {
            mode: 0o600,
            flag: 'wx',
          })
          process.stdout.write(
            `Branch probe: ${found.checked.length} of ${probe.branches.length} branches checked in ${((Date.now() - started) / 1000).toFixed(1)} s\n`,
          )
        }
      } catch (error) {
        process.stdout.write(
          `Branch probe failed: ${error instanceof Error ? error.message : String(error)}\n`,
        )
      }
    // The worker reads the graph from here on, and stops a runner that lingers.
    await new Promise<void>((resolve) => {
      if (process.send == null) resolve()
      else process.send({ setup: 'recorded' }, undefined, {}, () => resolve())
    })
    return 0
  } catch (error) {
    report(error)
    return 1
  }
}

export async function stageMain(port: Port): Promise<number> {
  const channel = new StepChannel(port)
  const controller = new AbortController()
  const stop = (why: string) => (): void => {
    controller.abort(new Error(why))
  }
  process.on('SIGTERM', stop('Stage stopped'))
  channel.onNotice((type, data) => {
    if (type === 'cancel')
      stop(
        typeof (data as { reason?: unknown } | null)?.reason === 'string'
          ? (data as { reason: string }).reason
          : 'Stage cancelled',
      )()
  })
  const snapshot = await new Promise<StageSnapshot>((resolve) => {
    channel.onNotice((type, data) => {
      if (type === 'init') resolve(data as StageSnapshot)
    })
    channel.notify('ready')
  })
  let result: {
    status: string
    value?: unknown
    reason?: string
    error?: string
  }
  try {
    const module = await load(snapshot.masonfile)
    const run = module[snapshot.function]
    if (typeof run !== 'function')
      throw new Error(
        `The Masonfile does not export a function named ${snapshot.function}`,
      )
    const out: ContextResult = {}
    const value: unknown = await (run as (ctx: unknown) => unknown)(
      createContext(snapshot, channel, controller.signal, out),
    )
    const json = JSON.stringify(value ?? null)
    if (Buffer.byteLength(json) > limits.outputBytes)
      throw new Error('A stage returns at most 64 KiB of JSON')
    result = {
      status: out.unstable == null ? 'succeeded' : 'unstable',
      value: JSON.parse(json),
      ...(out.unstable == null ? {} : { reason: out.unstable }),
    }
  } catch (error) {
    // A stop already explained itself in the log.
    if (error !== controller.signal.reason) report(error)
    result = {
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
    }
  }
  await channel.request('result', result)
  channel.close()
  return result.status === 'failed' ? 1 : 0
}

const [mode, file] = process.argv.slice(2)
if (
  process.argv[1] != null &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  // Node ends by itself once nothing is left running. process.exit() can hang
  // for good (see finish in worker/gitProxy.ts), so it is only for a Masonfile
  // that leaves a timer or socket open; the worker stops a runner that
  // lingers after its result even so.
  const done = (code: number): void => {
    process.exitCode = code
    process.disconnect?.()
    setTimeout(() => process.exit(code), 1000).unref()
  }
  if (mode === 'setup' && file != null) void setupMain(file).then(done)
  else if (mode === 'stage' && process.send != null)
    void stageMain(process as unknown as Port).then(done)
  else {
    process.stderr.write(
      'usage: runner.js setup <masonfile> | runner.js stage\n',
    )
    process.exit(2)
  }
}
