import {
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'
import {
  helperPaths,
  helperRequest,
  serveHelper,
  systemContext,
} from '../helper/server.js'
import {
  currentRelease,
  pruneReleases,
  renewRelease,
  runningInstall,
  serviceProgram,
  type RunningInstall,
} from '../release/install.js'
import path from 'node:path'
import { parseArgs, parseRoleCommand, single } from './args.js'
import { controlRequest } from './control.js'
import { resolveDataDir } from './dataDir.js'
import { takeUpdateRequest } from './update.js'
import { version as masonVersion } from '../version.js'
import {
  nodeStatus,
  startNode,
  type NodeStatus,
  type Role,
  type RunningNode,
} from './serve.js'
import type { EngineStatus, EngineOptions } from './engine.js'
import { MESH_PORT_HINT } from './mesh.js'
import { importDeployment } from '../master/import.js'
import { importHost } from '../host/import.js'
import type { ClientPasswordCosts } from '../auth/passwordProtocol.js'
import { readStdin, setupCommand, withStoppedMaster } from '../setup/cli.js'
import { prepareDataDir, writePrivate } from './dataDir.js'
import { PAIRING_FILE, readPairingFile } from './identity.js'
import { masterRecordsWorker } from './masterWorker.js'
import {
  HELPER_LABEL,
  helperUnit,
  hostSystem,
  installService,
  requestingRole,
  serviceDataDir,
  uninstallService,
  type ServiceSystem,
  CHECKOUT_UPDATES,
  installCommand,
  installHelperService,
  installProblem,
  uninstallHelperService,
} from './service.js'

export interface MainIO {
  out(line: string): void
  /** Standard input, read whole (for --password-stdin). */
  stdin?(): Promise<string>
  /** Client password costs for `mason setup`; calibrated when absent. */
  passwordCosts?: ClientPasswordCosts
  err(line: string): void
  /** The operating system for `--install` and `--uninstall`. */
  system(): ServiceSystem
  /**
   * Resolves when the process is asked to stop. A node or helper asks for
   * it before it serves, so it must begin listening when called, not after
   * an await; it never rejects. When `signal` aborts (the start failed), it
   * stops listening and never resolves; given one already aborted, it never
   * listens.
   */
  stopped(signal?: AbortSignal): Promise<void>
  /** How an installed service starts Mason. */
  program(): string[]
  /** Called once a node is serving, for tests. */
  started?(node: RunningNode): void
  /** How this Mason was installed; the running process's install by default. */
  install?: () => RunningInstall
  /** Unpacks a system install again as root's; `renewRelease` when absent. */
  renew?: (prefix: string) => Promise<void>
  /** The running Mason's version; this package's by default. */
  version?: string
  /** The command lines of this computer's processes, which pruning keeps the releases of; `ps` by default. */
  processes?: () => string[] | undefined
  /** Asks the privileged helper for an operation; over its socket by default. */
  helperRequest?: typeof helperRequest
  /**
   * The role commands' device engine: unset, the defaults (the binary
   * lookup); `false`, none; otherwise these fields replace the defaults.
   */
  engine?: false | Partial<EngineOptions>
}

export const processIO: MainIO = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  system: () => hostSystem(),
  // Listens from the call, so a signal that lands while a node starts waits
  // for it rather than killing it.
  stopped: (signal) =>
    new Promise((resolve) => {
      // Already aborted: its start has failed, so nothing listens.
      if (signal?.aborted) return
      const drop = (): void => {
        process.off('SIGTERM', stop)
        process.off('SIGINT', stop)
        signal?.removeEventListener('abort', drop)
      }
      const stop = (): void => {
        drop()
        resolve()
      }
      process.once('SIGTERM', stop)
      process.once('SIGINT', stop)
      signal?.addEventListener('abort', drop, { once: true })
    }),
  program: () =>
    serviceProgram(
      runningInstall(),
      process.execPath,
      realpathSync(process.argv[1]!),
    ),
}

const roles: readonly Role[] = ['master', 'worker', 'host']

/**
 * The commands the Go `mason` CLI runs now: masond names it and stops.
 * `host trust-root` is matched by its first two words, as `mason` does.
 */
export const MOVED_COMMANDS = [
  'api',
  'apple',
  'backup',
  'cloud',
  'cluster',
  'groups',
  'keys',
  'nodes',
  'people',
  'projects',
  'recover',
  'releases',
  'runs',
  'settings',
]

/** The moved command an argv starts with, or undefined. */
export function movedCommand(argv: readonly string[]): string | undefined {
  const [first, second] = argv
  if (first === 'host' && second === 'trust-root') return 'host trust-root'
  return first != null && MOVED_COMMANDS.includes(first) ? first : undefined
}

const usage = `Usage:
  masond [master] [--worker] [options]   run the master (a new installation also runs a worker; --worker adds one to an existing master)
  masond worker [options]                 run a worker
  masond host [options]                   run the host
  masond status [--data <dir>] [--json]   show a node's state
  masond update [--version <x.y.z>]       install a newer release and restart the services
  masond setup --username <name> --password-stdin [--api-key-out <file>]
  masond setup --restore --repository <url> --key-file <file> [--branch <b>] [--date YYYY-MM-DD]
  masond import --distribution <db> --builder <db> [--data <dir>]
  masond host import --distribution <db> [--storage <dir>] [--data <dir>]
  masond helper --user <name>             the privileged helper, run as root by its service
Options: --data <dir> --port <n> --link-port <n> --mesh-port <n> --listen <address> --link-listen <address>
  --web-cert <file> --web-key <file> --web-plain --web-origin <https origin> (a worker)
  --new-key --test-endpoints --slots <n>
  --forward-ports <lo>-<hi> (a master or worker: its range for lease-scoped port forwards)
  --install [--user <name>] --uninstall
Every other command (keys, projects, runs, nodes, cluster check, backup, …) is run by mason.`

/** Waits for a node service to come up and answer on its control socket. */
async function waitForControl(
  data: string,
  command: string,
  attempts = 60,
  delayMs = 500,
): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await controlRequest(data, command)
    } catch (error) {
      if (attempt >= attempts) throw error
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}

/** `running (PID 4242, restarts 0, mason-engine 4.0.0)`. */
export function engineLine(engine: EngineStatus): string {
  const details = [
    ...(engine.pid == null ? [] : [`PID ${engine.pid}`]),
    `restarts ${engine.restarts}`,
    ...(engine.lastExit == null || engine.state === 'running'
      ? []
      : [`last exit ${engine.lastExit}`]),
    ...(engine.version == null ? [] : [`mason-engine ${engine.version}`]),
  ]
  return `${engine.state} (${details.join(', ')})`
}

function printStatus(status: NodeStatus, io: MainIO): void {
  const lines: Array<[string, string | undefined]> = [
    ['Role', status.roles.join(' + ')],
    [
      'State',
      status.state + (status.pid == null ? '' : ` (PID ${status.pid})`),
    ],
    ['Version', status.version],
    ['Data', status.data],
    ['Fingerprint', status.fingerprint],
    ['Web', status.web],
    ['Link', status.link],
    ['Certificate SHA-256', status.certificateHash],
    ['Pin', status.pin],
    ['Pairing', status.pairing],
    ['Setup', status.setup],
    ['Test endpoints', status.testEndpoints ? 'enabled' : undefined],
    ['Backup', status.backup],
    ['Cloud budget', status.cloudBudget],
    ['Engine', status.engine == null ? undefined : engineLine(status.engine)],
    [
      'Mesh',
      status.mesh == null
        ? undefined
        : `not joined: ${status.mesh}` +
          (status.meshBindFailed === true ? `; ${MESH_PORT_HINT}` : ''),
    ],
  ]
  for (const [label, value] of lines)
    if (value != null) io.out(`${label}: ${value}`)
  for (const notice of status.notices ?? []) io.out(`Notice: ${notice}`)
}

async function roleCommand(
  role: Role,
  argv: string[],
  io: MainIO,
): Promise<number> {
  const command = parseRoleCommand(role, argv)
  const system = (): ServiceSystem => io.system()
  // The privileged helper serves a worker: a worker's own, `master
  // --worker`'s, and a new installation's master's, decided on the data
  // directory its service uses. On install, a master whose database does
  // not exist yet makes it, with the record, on its service's first start.
  const masterDir = (): string =>
    serviceDataDir({ data: command.dataFlag, user: command.user }, system())
  const helped = (installing: boolean): boolean => {
    if (role === 'worker' || command.options.coWorker === true) return true
    if (role !== 'master') return false
    const dir = masterDir()
    return (
      (installing && !existsSync(path.join(dir, 'master.sqlite'))) ||
      masterRecordsWorker(dir)
    )
  }
  if (command.uninstall) {
    const removed = uninstallService(
      { role, ...(command.user == null ? {} : { user: command.user }) },
      system(),
    )
    io.out(
      `Removed ${removed.label} (${removed.file}); the data directory is kept.`,
    )
    if (helped(false)) {
      const helper = uninstallHelperService(
        system(),
        helperPaths(system().platform).keyFile,
      )
      io.out(`Removed ${helper.label} (${helper.file}) and its master key.`)
    } else if (role === 'master') {
      // Only the data directory says whether the master ran a worker: one
      // installed with another --data is not found from here.
      const unit = helperUnit(system().platform)
      if ((system().exists ?? existsSync)(unit))
        io.out(
          `Left the privileged helper (${unit}) and its master key: ${masterDir()} holds no master that runs its own worker. A worker on this computer may still use it; if the master's data directory was another, run this again with --data <that directory> to remove them.`,
        )
    }
    return 0
  }
  // As root, --new-key also makes the helper forget the master's key.
  if (
    command.options.newKey === true &&
    process.geteuid?.() === 0 &&
    system().euid === 0 &&
    helped(false)
  ) {
    rmSync(helperPaths(system().platform).keyFile, { force: true })
    io.out(
      'The helper forgot the master key; the worker pairs again with a new key.',
    )
    if (!command.install) return 0
  }
  if (command.install) {
    // Decided before the service starts and makes the database; without
    // root, installService refuses first.
    const installHelper = system().euid === 0 && helped(true)
    if (
      system().euid === 0 &&
      (role === 'host' || installHelper || system().platform === 'linux')
    )
      await renewProgram(system(), io)
    const installed = installService(
      {
        role,
        ...(command.options.coWorker ? { coWorker: true } : {}),
        ...(command.dataFlag == null ? {} : { data: command.dataFlag }),
        ...(command.user == null ? {} : { user: command.user }),
        ...(command.pairingFile == null
          ? {}
          : {
              pairingFile: JSON.stringify(
                readPairingFile(readFileSync(command.pairingFile, 'utf8')),
              ),
            }),
        program: io.program(),
        args: command.serviceArgs,
      },
      io.system(),
    )
    if (command.pairingFile != null) {
      rmSync(command.pairingFile, { force: true })
      io.out(
        'Moved the pairing file into the data directory; the master pairs with this machine itself.',
      )
    }
    io.out(
      `Installed ${installed.label} for ${installed.user} (${installed.file}); data in ${installed.data}.`,
    )
    if (installed.notice != null) io.out(installed.notice)
    if (installHelper) {
      const helper = installHelperService(
        {
          ...(command.user == null ? {} : { user: command.user }),
          program: io.program(),
        },
        system(),
      )
      io.out(helper.notice ?? `Installed ${helper.label} (${helper.file}).`)
    }
    if (command.pairingFile != null) return 0
    if (role === 'master') {
      const code = path.join(installed.data, 'setup-code')
      await waitForControl(installed.data, 'status')
      if (existsSync(code))
        io.out(`Setup code: ${readFileSync(code, 'utf8').trim()}`)
    } else
      io.out(
        `Pairing key: ${String(await waitForControl(installed.data, 'pairing'))}`,
      )
    return 0
  }
  if (command.pairingFile != null) {
    // In the foreground the pairing material goes into this user's data directory.
    const dir = prepareDataDir(command.options.data)
    writePrivate(
      path.join(dir, PAIRING_FILE),
      JSON.stringify(
        readPairingFile(readFileSync(command.pairingFile, 'utf8')),
      ),
    )
    rmSync(command.pairingFile, { force: true })
  }
  const { engine, ...rest } = command.options
  const words = io.program()
  const options = {
    ...rest,
    serviceArgs: command.serviceArgs,
    serviceProgram: { words, onPath: masondOnPath(words) },
  }
  const node = await serveUntilStopped(io, 'node', async () => {
    const node = await startNode(
      io.engine === false
        ? options
        : { ...options, engine: { ...engine, ...io.engine } },
      io.out,
    )
    io.started?.(node)
    return node
  })
  await node.close()
  return 0
}

/**
 * Before root is given an updater or a helper to run: a system install whose
 * files another account can change, as Mason 2.17 and earlier installed them,
 * is unpacked again as root's. `installService` and `installHelperService`
 * say what is left to do when it could not be. True when it was unpacked.
 */
async function renewProgram(
  system: ServiceSystem,
  io: MainIO,
): Promise<boolean> {
  const install = io.install?.() ?? runningInstall()
  if (install.kind !== 'system' || install.prefix == null) return false
  if (system.changeable(io.program())?.renewable !== true) return false
  try {
    await (io.renew ?? renewRelease)(install.prefix)
    io.out(`Installed the files in ${install.prefix} again as root’s.`)
    return true
  } catch (error) {
    io.out(
      `Could not install the files in ${install.prefix} again as root’s: ${(error as Error).message}.`,
    )
    return false
  }
}

/** Whether `sudo masond` finds this program: a link to it in a system directory. */
export function masondOnPath(
  program: string[],
  dirs = ['/usr/local/bin', '/usr/bin'],
): boolean {
  if (program.length !== 1) return false
  try {
    const own = realpathSync(program[0]!)
    const first = dirs
      .map((dir) => path.join(dir, 'masond'))
      .find((file) => existsSync(file))
    return first != null && realpathSync(first) === own
  } catch {
    return false
  }
}

/**
 * Starts a node or the helper with its stop already asked for, then waits
 * for the stop. A SIGTERM that lands once the node has printed its address
 * or pairing key, before it is up, then stops it cleanly instead of killing
 * it; the stop is said and kept until the start ends, and a start that then
 * fails still fails. A start that fails
 * stops listening for the stop.
 */
async function serveUntilStopped<T>(
  io: MainIO,
  what: 'node' | 'helper',
  start: () => Promise<T>,
): Promise<T> {
  const failed = new AbortController()
  let up = false
  const stopped = io.stopped(failed.signal).then(() => {
    if (!up) io.out(`Stopping the ${what} once its start ends`)
  })
  // Handled from here, so a start that throws leaves no rejection unseen.
  stopped.catch(() => undefined)
  let served: T
  try {
    served = await start()
  } catch (error) {
    failed.abort()
    throw error
  }
  up = true
  await stopped
  return served
}

/** `mason import`: a stopped master's database from the current deployment. */
async function importCommand(argv: string[], io: MainIO): Promise<number> {
  const args = parseArgs(argv, ['--data', '--distribution', '--builder'], [])
  const distribution = single(args, '--distribution')
  const builder = single(args, '--builder')
  if (distribution == null || builder == null || args.positional.length !== 0)
    throw new Error(
      'Usage: mason import --distribution <db> --builder <db> [--data <dir>]',
    )
  for (const file of [distribution, builder])
    if (!existsSync(file)) throw new Error(`No database at ${file}`)
  const summary = await withStoppedMaster(
    resolveDataDir(single(args, '--data')),
    (master) => importDeployment(master, { distribution, builder }),
  )
  io.out(JSON.stringify(summary, null, 2))
  return 0
}

/** `mason helper --user <name>`: the privileged helper, run as root by its service. */
async function helperCommand(argv: string[], io: MainIO): Promise<number> {
  const args = parseArgs(
    argv,
    ['--user', '--socket', '--key-file', '--work'],
    [],
  )
  const name = single(args, '--user')
  const system = io.system()
  if (system.euid !== 0)
    throw new Error('The helper runs as root, from its service')
  const user = name == null ? undefined : system.user(name)
  if (user == null) throw new Error('Usage: mason helper --user <name>')
  // The helper of Mason 2.17 or earlier installed this release with files of
  // another account. Corrected, it starts again from root's: its service
  // manager sees to that. Otherwise it serves, since it is also what installs
  // the release again when the master sends it.
  if (await renewProgram(system, io)) {
    if (system.changeable(io.program()) == null) {
      io.out('Starting again from the files installed as root’s.')
      return 0
    }
  }
  const wrong = installProblem(io.program(), system)
  if (wrong != null) io.out(`Notice: ${wrong.problem}.`)
  // A helper beside another Mason's keeps its own socket, key and work.
  const keyFile = single(args, '--key-file')
  const work = single(args, '--work')
  const server = await serveUntilStopped(io, 'helper', async () => {
    const server = await serveHelper(
      single(args, '--socket') ?? helperPaths(system.platform).socket,
      systemContext(
        system.platform,
        { name: name!, ...user },
        {
          ...(keyFile == null ? {} : { keyFile }),
          ...(work == null ? {} : { work }),
        },
      ),
    )
    io.out(`Mason helper serving ${name!}`)
    return server
  })
  server.close()
  return 0
}

/**
 * `mason update [--version <x.y.z> | --request <file>]`: installs a newer
 * release the way install.sh does and restarts this user's Mason services.
 * The data directories stay as they are. `--request` takes the version from
 * the request a node writes when its master asks it to update, and restarts
 * that node alone: the computer's other nodes may be another master's, or
 * running a stage, and are updated by their own master. The node is restarted
 * into a release already installed too, since it runs an older one.
 */
async function updateCommand(argv: string[], io: MainIO): Promise<number> {
  const args = parseArgs(argv, ['--version', '--request'], [])
  let version = single(args, '--version')
  const request = single(args, '--request')
  // Read when a service is restarted: a checkout is refused before that.
  const system = (): ServiceSystem => io.system()
  const uid = Number(process.env.SUDO_UID ?? process.getuid?.() ?? 0)
  const restart = (role: string, user: number, allowFailure: boolean): void => {
    if (system().platform === 'darwin')
      system().run(
        'launchctl',
        ['kickstart', '-k', `gui/${user}/app.mason.${role}`],
        allowFailure,
      )
    else
      system().run('systemctl', ['try-restart', `mason-${role}`], allowFailure)
  }
  /** Restarts the node whose updater this is, if one is; whether it was. */
  let restartOwn: (() => boolean) | undefined
  if (request != null) {
    if (version != null)
      throw new Error('mason update takes --version or --request, not both')
    const file = path.resolve(request)
    restartOwn = (): boolean => {
      const { uid } = statSync(path.dirname(file))
      const role = requestingRole(file, system(), { uid, home: homedir() })
      if (role == null) return false
      try {
        restart(role, uid, false)
      } catch (error) {
        throw new Error(
          `The release is installed, but the ${role} could not be restarted into it: ${(error as Error).message}`,
        )
      }
      io.out(
        `Restarted the ${role} into the new release; its data directory is unchanged.`,
      )
      return true
    }
    const running = io.version ?? masonVersion
    version = takeUpdateRequest(request, running)
    if (version == null) {
      io.out(`Already on ${running}.`)
      restartOwn()
      return 0
    }
  }
  const install = io.install?.() ?? runningInstall()
  if (install.kind === 'checkout') throw new Error(CHECKOUT_UPDATES)
  const script = path.join(install.appRoot, 'release', 'install.sh')
  if (!existsSync(script))
    throw new Error(
      `This install has no copy of install.sh. Install the release again: ${installCommand(install.kind === 'user')}`,
    )
  const status = await new Promise<number>((resolve) => {
    const child = spawn(
      'bash',
      [
        script,
        ...(install.kind === 'user' ? ['--user'] : []),
        ...(version == null ? [] : ['--version', version]),
      ],
      {
        stdio: 'inherit',
        env: { ...process.env, MASON_PREFIX: install.prefix! },
      },
    )
    child.on('close', (code) => {
      resolve(code ?? 1)
    })
  })
  if (status !== 0) return status
  if (restartOwn?.() !== true) {
    for (const role of ['master', 'worker', 'host']) restart(role, uid, true)
    io.out(
      'Restarted the Mason services of this account into the new release; their data directories are unchanged.',
    )
    // The helper serves a worker, whose own update restarts it.
    await restartHelper(system(), io)
  }
  // Only the new release and the one that ran before it stay installed,
  // and any an older service still runs.
  const current = currentRelease(install.prefix!)
  const { removed, failed } = pruneReleases(
    install.prefix!,
    [...(current == null ? [] : [current]), path.basename(install.appRoot)],
    io.processes == null ? {} : { commands: io.processes() },
  )
  if (removed.length > 0)
    io.out(`Removed older releases: ${removed.join(', ')}.`)
  if (failed.length > 0)
    io.out(
      `Could not remove older releases: ${failed.join(', ')}. Run mason update with sudo to remove them.`,
    )
  return 0
}

/**
 * After an update, the root helper too, once the services it serves run
 * the new release: asked over its socket, it restarts when the requests in
 * progress (a package or Xcode install) are done. A helper that does not
 * answer (one from before this was asked of it) is restarted by its service
 * manager, which needs root; what could not be done is said.
 */
async function restartHelper(system: ServiceSystem, io: MainIO): Promise<void> {
  const darwin = system.platform === 'darwin'
  const unit = helperUnit(system.platform)
  if (!(system.exists ?? existsSync)(unit)) return
  try {
    await (io.helperRequest ?? helperRequest)(
      helperPaths(system.platform).socket,
      'helper.restart',
      {},
      10_000,
    )
    io.out(
      'The privileged helper restarts into the new release once the requests it is serving are done.',
    )
    return
  } catch (error) {
    const [command, args] = darwin
      ? ['launchctl', ['kickstart', '-k', `system/${HELPER_LABEL}`]]
      : ['systemctl', ['try-restart', 'mason-helper']]
    const why = `it did not take the request (${(error as Error).message})`
    if (system.euid !== 0) {
      io.out(
        `Could not restart the privileged helper: ${why}, and restarting its service needs root. Run sudo ${command} ${args.join(' ')}.`,
      )
      return
    }
    try {
      system.run(command, args)
      io.out('Restarted the privileged helper into the new release.')
    } catch (failure) {
      io.out(
        `Could not restart the privileged helper: ${why}, and ${command} failed (${(failure as Error).message}).`,
      )
    }
  }
}

/** Runs a node command: `masond`, `masond worker`, `masond status`, … */
export async function nodeMain(
  argv: string[],
  io: MainIO = processIO,
): Promise<number> {
  try {
    const [first, ...rest] = argv
    // `masond setup --help` (and `mason update --help`, which mason hands
    // here) prints the usage rather than refusing the option.
    if (first === 'help' || argv.includes('--help') || argv.includes('-h')) {
      io.out(usage)
      return 0
    }
    const moved = movedCommand(argv)
    if (moved != null)
      throw new Error(
        `\`${moved}\` is a mason command now: run \`mason ${moved} …\``,
      )
    if (first == null || first.startsWith('--'))
      return await roleCommand('master', argv, io)
    if (first === 'host' && rest[0] === 'import') {
      const args = parseArgs(
        rest.slice(1),
        ['--data', '--distribution', '--storage'],
        [],
      )
      const distribution = single(args, '--distribution')
      if (distribution == null || args.positional.length !== 0)
        throw new Error(
          'Usage: mason host import --distribution <db> [--storage <dir>] [--data <dir>]',
        )
      if (!existsSync(distribution))
        throw new Error(`No database at ${distribution}`)
      const storage = single(args, '--storage')
      const summary = importHost(resolveDataDir(single(args, '--data')), {
        distribution,
        ...(storage == null ? {} : { storage }),
      })
      io.out(JSON.stringify(summary, null, 2))
      return 0
    }
    if ((roles as readonly string[]).includes(first))
      return await roleCommand(first as Role, rest, io)
    if (first === 'setup')
      return await setupCommand(rest, {
        out: io.out,
        stdin: io.stdin ?? readStdin,
        ...(io.passwordCosts == null ? {} : { costs: io.passwordCosts }),
      })
    if (first === 'import') return await importCommand(rest, io)
    if (first === 'helper') return await helperCommand(rest, io)
    if (first === 'update') return await updateCommand(rest, io)
    if (first === 'status') {
      const args = parseArgs(rest, ['--data'], ['--json'])
      if (args.positional.length !== 0) throw new Error(usage)
      const data = resolveDataDir(single(args, '--data'))
      if (!existsSync(data))
        throw new Error(`No Mason data directory at ${data}`)
      const status = await nodeStatus(data, (command) =>
        controlRequest(data, command),
      )
      if (args.flags.has('--json')) io.out(JSON.stringify(status))
      else printStatus(status, io)
      return 0
    }
    throw new Error(usage)
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error))
    return 1
  }
}
