import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { KEPT } from '../release/install.js'
import { programChangeable } from '../release/rootOnly.js'
import { repository } from '../version.js'
import { PAIRING_FILE } from './identity.js'
import type { Role } from './serve.js'

/** What service installation needs from the operating system. */
export interface ServiceSystem {
  platform: 'darwin' | 'linux'
  /** Effective user ID of this process. */
  euid: number
  env: Record<string, string | undefined>
  /** A user's IDs and home directory, or undefined when there is none. */
  user(name: string): { uid: number; gid: number; home: string } | undefined
  /** Creates a system user with a home directory and no login shell. */
  createSystemUser(name: string, home: string, groups: string[]): void
  groupExists(name: string): boolean
  writeFile(
    file: string,
    content: string,
    owner: { uid: number; gid: number },
    mode: number,
  ): void
  removeFile(file: string): void
  makeDirectory(
    dir: string,
    owner: { uid: number; gid: number },
    mode: number,
  ): void
  /**
   * Runs a command; `allowFailure` ignores a nonzero exit. `launchctl
   * bootout` is over once the job is gone.
   */
  run(command: string, args: string[], allowFailure?: boolean): void
  /** Whether a file exists; `existsSync` when absent. */
  exists?(file: string): boolean
  /** A file's content, or undefined when it cannot be read; from disk when absent. */
  readFile?(file: string): string | undefined
  /** The part of a program that keeps root from running it (`programChangeable`), if any. */
  changeable(program: string[]): ReturnType<typeof programChangeable>
}

export interface ServiceRequest {
  role: Role
  coWorker?: boolean
  /** `--data` as given, or undefined for the service user's default. */
  data?: string
  /** `--user` as given. */
  user?: string
  /** The program that starts Mason: Node and the CLI script, or a launcher. */
  program: string[]
  /** Options passed on to the service (`--port`, `--link-port`, …). */
  args: string[]
  /** A cloud machine's pairing file's content, written owner-only into the data directory. */
  pairingFile?: string
}

export interface ServiceInstall {
  label: string
  file: string
  user: string
  uid: number
  data: string
  /** Why the service has no updater, and what to do, when it has none. */
  notice?: string
}

const SYSTEM_USER = 'mason'
const SYSTEM_HOME = '/var/lib/mason'
const MACOS_ACCOUNT =
  'On macOS Mason runs in a logged-in account, which Xcode and keychains need: run this with sudo from that account, or pass --user <name>'

export const serviceLabel = (role: Role): string => `app.mason.${role}`

/** Escapes a string for a launchd plist. */
function xml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}
/** Quotes a word for a systemd `ExecStart=` line. */
function systemdWord(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value
  return '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'
}

/**
 * The account a service runs as: `--user`, else the user who ran `sudo`, else
 * — on a Linux machine with only root, as on a fresh server or under
 * cloud-init — the `mason` system user.
 */
function serviceUser(
  request: ServiceRequest,
  system: ServiceSystem,
): { name: string; uid: number; gid: number; home: string; created: boolean } {
  if (system.euid !== 0)
    throw new Error('Installing a service needs root: run it with sudo')
  let name = request.user ?? system.env.SUDO_USER
  if (name === 'root') name = undefined
  if (name == null) {
    if (system.platform === 'darwin') throw new Error(MACOS_ACCOUNT)
    let account = system.user(SYSTEM_USER)
    let created = false
    if (account == null) {
      system.createSystemUser(
        SYSTEM_USER,
        SYSTEM_HOME,
        system.groupExists('docker') ? ['docker'] : [],
      )
      account = system.user(SYSTEM_USER)
      created = true
      if (account == null) throw new Error('Could not create the mason user')
    }
    return { name: SYSTEM_USER, ...account, created }
  }
  const account = system.user(name)
  if (account == null) throw new Error(`No user named ${name}`)
  if (account.uid === 0) throw new Error('A Mason service never runs as root')
  return { name, ...account, created: false }
}

/**
 * The data directory a service of this request uses: `--data`, else the
 * service user's `~/.mason`. The user is found as `installService` finds
 * it, without creating one: `--user`, else the user who ran `sudo`, else
 * on Linux the `mason` system user's home.
 */
export function serviceDataDir(
  request: Pick<ServiceRequest, 'data' | 'user'>,
  system: ServiceSystem,
): string {
  if (request.data != null) return path.resolve(request.data)
  let name = request.user ?? system.env.SUDO_USER
  if (name === 'root') name = undefined
  if (name == null) {
    if (system.platform === 'darwin') throw new Error(MACOS_ACCOUNT)
    return path.join(system.user(SYSTEM_USER)?.home ?? SYSTEM_HOME, '.mason')
  }
  const account = system.user(name)
  if (account == null) throw new Error(`No user named ${name}`)
  return path.join(account.home, '.mason')
}

/** A node's update request, in its data directory: `{ version, at }`. */
export const UPDATE_REQUEST = 'update-request.json'

/** The systemd units (`.path` and `.service`) that update a role's install as root. */
export function updaterUnit(role: string): string {
  return `mason-${role}-update`
}

/**
 * The launchd job that updates the install of a macOS user's host. Each
 * account of a Mac may have a host, so the job is named for its user.
 */
export const updaterLabel = (role: string, uid: number): string =>
  `app.mason.${role}-update-${uid}`

/**
 * The files that make a role's updater on a platform: its systemd path
 * unit, or on macOS its launchd job, root's or that of the user whose home
 * holds the program.
 */
export function updaterFiles(
  role: string,
  platform: ServiceSystem['platform'],
  user: { uid: number; home: string },
): string[] {
  if (platform !== 'darwin')
    return [`/etc/systemd/system/${updaterUnit(role)}.path`]
  const plist = `${updaterLabel(role, user.uid)}.plist`
  return [
    path.join('/Library/LaunchDaemons', plist),
    path.join(user.home, 'Library', 'LaunchAgents', plist),
  ]
}

/** This process's home directory, or `/` for a user ID that has none (a container's). */
export function ownHome(): string {
  try {
    return homedir()
  } catch {
    return '/'
  }
}

type Changeable = NonNullable<ReturnType<ServiceSystem['changeable']>>

/** Why root does not run a program with a file that another account can change. */
const notForRoot = (found: Changeable): string =>
  `root runs Mason only from files that root alone can change, and ${
    found.uid === 0 ? 'other accounts' : `user ${found.uid}`
  } can change ${found.file}`

/** What makes a program's files root's, when installing the release again does not; `again` is what to run after that. */
function rootRemedy(
  found: Changeable,
  program: string[],
  again: string,
): string {
  const { file } = found
  // The prefix or a directory above it; one in a home stays its user's.
  const above = program.some((word) => word.startsWith(file + path.sep))
  return above && !/^\/(?:Users|home|root)(?:\/|$)/.test(file)
    ? `Make it root’s: sudo chown root ${shellWord(file)} && sudo chmod go-w ${shellWord(file)}, then run ${again}`
    : SYSTEM_INSTALL
}

/** Whether a program is Node and a script, as `serviceProgram` starts a source checkout. */
const fromCheckout = (program: string[]): boolean => program.length > 1

export const CHECKOUT_UPDATES =
  'This Mason runs from a source checkout; update it with git'

/** The documented command that installs Mason's latest release, for an install without its own `install.sh`. */
export const installCommand = (user: boolean): string =>
  `curl -fsSL https://github.com/${repository ?? 'EdgeApp/mason'}/releases/latest/download/install.sh | ${
    user ? 'bash -s -- --user' : 'sudo bash'
  }`

/**
 * Why no updater can update a program, whether or not it has one: it runs
 * from a source checkout, or its release came without `install.sh`, as
 * Mason 2.17 or earlier installed one a master pushed.
 */
export function updateObstacle(
  program: string[],
  home: string,
): string | undefined {
  if (fromCheckout(program)) return CHECKOUT_UPDATES
  let release
  try {
    release = path.resolve(realpathSync(program[0] ?? ''), '../..')
  } catch {
    return undefined
  }
  return existsSync(path.join(release, KEPT, 'install.sh'))
    ? undefined
    : `This install has no copy of install.sh. Install the release again: ${installCommand(inHome(program, home))}`
}

/**
 * Why `--install` gives a program no updater whatever release it is, for a
 * node that has none: undefined when `--install` adds one.
 */
export function updaterObstacle(
  role: string,
  program: string[],
  home: string,
  system: Pick<ServiceSystem, 'platform' | 'changeable'>,
): string | undefined {
  if (
    system.platform === 'darwin' &&
    (role !== 'host' || inHome(program, home))
  )
    return undefined
  let found
  try {
    found = system.changeable(program)
  } catch {
    // This account cannot read every file; `--install`, as root, can.
  }
  return found == null || found.renewable
    ? undefined
    : `${notForRoot(found)}. ${rootRemedy(found, program, `sudo masond ${role} --install`)}`
}

/** The privileged helper's LaunchDaemon or systemd unit. */
export const helperUnit = (platform: ServiceSystem['platform']): string =>
  platform === 'darwin'
    ? `/Library/LaunchDaemons/${HELPER_LABEL}.plist`
    : '/etc/systemd/system/mason-helper.service'

/**
 * What a worker tells its master when root runs its helper from files that
 * another account can change: why it should not, with what a person does,
 * and whether installing the release again corrects it, which the master
 * then has the helper do. Undefined for a program no installed helper runs.
 */
export function installProblem(
  program: string[],
  system: Pick<ServiceSystem, 'platform' | 'changeable' | 'readFile'>,
): { problem: string; renewable: boolean } | undefined {
  const unit = readWith(system)(helperUnit(system.platform))
  const word = system.platform === 'darwin' ? xml : systemdWord
  if (unit == null || !program.every((part) => unit.includes(word(part))))
    return undefined
  let found
  try {
    found = system.changeable(program)
  } catch {
    // This account cannot read every file; the helper, as root, can.
  }
  if (found == null) return undefined
  return {
    renewable: found.renewable,
    problem: `${notForRoot(found)}. ${
      found.renewable
        ? 'Run sudo mason update on it, which installs the files again as root'
        : rootRemedy(found, program, 'sudo mason update')
    }`,
  }
}

const SYSTEM_INSTALL =
  'Install Mason with install.sh as root, without --user, in a directory that root alone can change (/opt/mason, the default), and install the service from there'

const inHome = (program: string[], home: string): boolean =>
  program.some((word) => word.startsWith(home + path.sep))

/** How a system reads a file: from disk, unless a test stands in. */
const readWith =
  (system: Pick<ServiceSystem, 'readFile'>) =>
  (name: string): string | undefined => {
    if (system.readFile != null) return system.readFile(name)
    try {
      return readFileSync(name, 'utf8')
    } catch {
      return undefined
    }
  }

/** The role whose installed updater takes its requests from `file`, if any. */
export function requestingRole(
  file: string,
  system: Pick<ServiceSystem, 'platform' | 'readFile'>,
  user: { uid: number; home: string },
): Role | undefined {
  const read = readWith(system)
  const line =
    system.platform === 'darwin'
      ? `<string>${xml(file)}</string>`
      : `PathExists=${systemdWord(file)}`
  return (['master', 'worker', 'host'] as const).find((role) =>
    updaterFiles(role, system.platform, user).some((name) =>
      read(name)
        ?.split('\n')
        .some((text) => text.trim() === line),
    ),
  )
}

/** Quotes a word for a POSIX shell, when it needs it. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value)
    ? value
    : `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * The command that installs a running node's service again as it runs now,
 * which also writes its updater. A service never runs as root, so a node
 * that does names no user and `--install` picks one.
 */
export function reinstallCommand(node: {
  role: Role
  /** The node's account; undefined when it has no name. */
  user: string | undefined
  data: string
  serviceArgs: readonly string[]
  /** The program to run, when sudo does not find `masond`. */
  program?: readonly string[]
}): string {
  // The service starts in /, so its files are named from there.
  const args = node.serviceArgs.map((word, i, all) =>
    /^--web-(cert|key)$/.test(all[i - 1] ?? '') ? path.resolve(word) : word,
  )
  return [
    'sudo',
    ...(node.program ?? ['masond']),
    node.role,
    '--install',
    ...(node.user == null || node.user === 'root' ? [] : ['--user', node.user]),
    '--data',
    node.data,
    ...args,
  ]
    .map(shellWord)
    .join(' ')
}

/**
 * Installs the job that updates a macOS host when its node writes a
 * request: launchd runs it while the request file exists, and the updater
 * removes the file first. It is the user's when the program is in the
 * user's home, and else root's, when root alone can change the program.
 * Returns why there is no job, if there is none.
 */
function installUpdaterJob(
  role: Role,
  program: string[],
  data: string,
  user: { uid: number; gid: number; home: string },
  system: ServiceSystem,
): string | undefined {
  const label = updaterLabel(role, user.uid)
  const [daemon, agent] = updaterFiles(role, 'darwin', user) as [string, string]
  const asUser = inHome(program, user.home)
  // The program may have moved in or out of the home since the last install.
  removeUpdaterJob(role, user, system)
  if (!asUser || fromCheckout(program)) {
    const why = noUpdater(role, program, system)
    if (why != null) return why
  }
  const file = asUser ? agent : daemon
  const request = path.join(data, UPDATE_REQUEST)
  // Root's log is not in the user's data directory, where the user could
  // point its name at another file.
  const log = asUser
    ? path.join(data, `${role}-update.log`)
    : `/Library/Logs/mason-${role}-update-${user.uid}.log`
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${[...program, 'update', '--request', request].map((word) => `    <string>${xml(word)}</string>`).join('\n')}
  </array>
${
  asUser
    ? ''
    : `  <key>EnvironmentVariables</key>
  <dict>
    <key>SUDO_UID</key><string>${user.uid}</string>
  </dict>
`
}  <key>KeepAlive</key>
  <dict>
    <key>PathState</key>
    <dict>
      <key>${xml(request)}</key><true/>
    </dict>
  </dict>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`
  system.writeFile(
    file,
    plist,
    asUser ? { uid: user.uid, gid: user.gid } : { uid: 0, gid: 0 },
    0o644,
  )
  const domain = asUser ? `gui/${user.uid}` : 'system'
  try {
    system.run('launchctl', ['enable', `${domain}/${label}`])
    system.run('launchctl', ['bootstrap', domain, file])
  } catch (error) {
    // A node with the file would take the master's requests.
    removeUpdaterJob(role, user, system)
    return `The ${role} runs, but has no updater: ${(error as Error).message}. Run this command again to add it.`
  }
  return undefined
}

/** What `--install` says when root may not run a program's updater; undefined when it may. */
function noUpdater(
  role: Role,
  program: string[],
  system: ServiceSystem,
): string | undefined {
  if (fromCheckout(program))
    return `The ${role} runs, but has no updater. ${CHECKOUT_UPDATES}.`
  const found = system.changeable(program)
  return found == null
    ? undefined
    : `The ${role} runs, but has no updater: ${notForRoot(found)}. ${thenAgain(found, program)}`
}

/** What a person does before `--install` can give root its part. */
const thenAgain = (found: Changeable, program: string[]): string =>
  found.renewable
    ? 'Run sudo mason update, which installs the files again as root, then this command again.'
    : `${rootRemedy(found, program, 'this command again')}.`

/** Unloads and removes a macOS host's updater job, root's and the user's. */
function removeUpdaterJob(
  role: Role,
  user: { uid: number; home: string },
  system: ServiceSystem,
): void {
  const label = updaterLabel(role, user.uid)
  for (const domain of ['system', `gui/${user.uid}`])
    system.run('launchctl', ['bootout', `${domain}/${label}`], true)
  for (const file of updaterFiles(role, 'darwin', user)) system.removeFile(file)
}

/** Installs the role as a service of its user and starts it. */
export function installService(
  request: ServiceRequest,
  system: ServiceSystem,
): ServiceInstall {
  const user = serviceUser(request, system)
  const owner = { uid: user.uid, gid: user.gid }
  const data = serviceDataDir(
    { data: request.data, user: request.user ?? user.name },
    system,
  )
  system.makeDirectory(data, owner, 0o700)
  // A cloud machine's pairing material is in place before the service first starts.
  if (request.pairingFile != null)
    system.writeFile(
      path.join(data, PAIRING_FILE),
      request.pairingFile,
      owner,
      0o600,
    )
  const label = serviceLabel(request.role)
  const command = [
    ...request.program,
    request.role,
    ...(request.coWorker ? ['--worker'] : []),
    '--data',
    data,
    ...request.args.filter((word) => word !== '--worker'),
  ]
  if (system.platform === 'darwin') {
    const agents = path.join(user.home, 'Library', 'LaunchAgents')
    system.makeDirectory(agents, owner, 0o755)
    const file = path.join(agents, label + '.plist')
    const log = path.join(data, `${request.role}.log`)
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${command.map((word) => `    <string>${xml(word)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`
    system.writeFile(file, plist, owner, 0o644)
    const domain = `gui/${user.uid}`
    system.run('launchctl', ['bootout', `${domain}/${label}`], true)
    // A label left disabled (launchctl disable, or unload -w) refuses bootstrap.
    system.run('launchctl', ['enable', `${domain}/${label}`])
    system.run('launchctl', ['bootstrap', domain, file])
    // After the host: one whose updater does not load still runs.
    const notice =
      request.role === 'host'
        ? installUpdaterJob(request.role, request.program, data, user, system)
        : undefined
    return {
      label,
      file,
      user: user.name,
      uid: user.uid,
      data,
      ...(notice == null ? {} : { notice }),
    }
  }
  const unit = `mason-${request.role}`
  const file = `/etc/systemd/system/${unit}.service`
  const content = `[Unit]
Description=Mason ${request.role}
After=network-online.target
Wants=network-online.target

[Service]
User=${user.name}
Group=${user.gid}
Environment=HOME=${systemdWord(user.home)}
ExecStart=${command.map(systemdWord).join(' ')}
Restart=always
RestartSec=5
# A stage's process killed for memory fails that stage; the default (stop)
# would stop the whole service and cancel every stage on it.
OOMPolicy=continue
UMask=0077

[Install]
WantedBy=multi-user.target
`
  system.writeFile(file, content, { uid: 0, gid: 0 }, 0o644)
  // The node's updater: over its link the node only writes a request naming
  // a version in its data directory; root installs that release.
  const updater = updaterUnit(request.role)
  const requestFile = path.join(data, UPDATE_REQUEST)
  const notice = noUpdater(request.role, request.program, system)
  if (notice != null) {
    removeUpdaterUnits(request.role, system)
    system.run('systemctl', ['daemon-reload'])
    system.run('systemctl', ['enable', unit])
    system.run('systemctl', ['restart', unit])
    return { label: unit, file, user: user.name, uid: user.uid, data, notice }
  }
  system.writeFile(
    `/etc/systemd/system/${updater}.path`,
    `[Unit]
Description=Mason ${request.role} update requests

[Path]
PathExists=${systemdWord(requestFile)}
Unit=${updater}.service

[Install]
WantedBy=multi-user.target
`,
    { uid: 0, gid: 0 },
    0o644,
  )
  system.writeFile(
    `/etc/systemd/system/${updater}.service`,
    `[Unit]
Description=Mason ${request.role} update to the requested release

[Service]
Type=oneshot
ExecStart=${[...request.program, 'update', '--request', requestFile].map(systemdWord).join(' ')}
`,
    { uid: 0, gid: 0 },
    0o644,
  )
  system.run('systemctl', ['daemon-reload'])
  system.run('systemctl', ['enable', unit])
  system.run('systemctl', ['enable', '--now', `${updater}.path`])
  system.run('systemctl', ['restart', unit])
  return { label: unit, file, user: user.name, uid: user.uid, data }
}

/** Stops and removes a role's systemd updater units. */
function removeUpdaterUnits(role: Role, system: ServiceSystem): void {
  const updater = updaterUnit(role)
  system.run('systemctl', ['disable', '--now', `${updater}.path`], true)
  system.removeFile(`/etc/systemd/system/${updater}.path`)
  system.removeFile(`/etc/systemd/system/${updater}.service`)
}

/** Stops and removes the role's service; its data directory stays. */
export function uninstallService(
  request: Pick<ServiceRequest, 'role' | 'user'>,
  system: ServiceSystem,
): { label: string; file: string } {
  if (system.euid !== 0)
    throw new Error('Removing a service needs root: run it with sudo')
  const label = serviceLabel(request.role)
  if (system.platform === 'darwin') {
    let name = request.user ?? system.env.SUDO_USER
    if (name === 'root') name = undefined
    if (name == null)
      throw new Error(
        'Run this with sudo from the account the service runs as, or pass --user',
      )
    const user = system.user(name)
    if (user == null) throw new Error(`No user named ${name}`)
    const file = path.join(
      user.home,
      'Library',
      'LaunchAgents',
      label + '.plist',
    )
    if (request.role === 'host') removeUpdaterJob(request.role, user, system)
    system.run('launchctl', ['bootout', `gui/${user.uid}/${label}`], true)
    system.removeFile(file)
    return { label, file }
  }
  const unit = `mason-${request.role}`
  const file = `/etc/systemd/system/${unit}.service`
  removeUpdaterUnits(request.role, system)
  system.run('systemctl', ['disable', '--now', unit], true)
  system.removeFile(file)
  system.run('systemctl', ['daemon-reload'])
  return { label: unit, file }
}

type Exec = (
  command: string,
  args: string[],
  options: { encoding?: 'utf8'; stdio?: unknown },
) => string | Buffer

/** How long launchd has to let a job go; it kills one that does not end in 20 s. */
const UNLOAD_WAIT_MS = 60_000

/** The real operating system; `exec` runs its commands. */
export function hostSystem(
  platform: NodeJS.Platform = process.platform,
  exec: Exec = execFileSync as unknown as Exec,
): ServiceSystem {
  if (platform !== 'darwin' && platform !== 'linux')
    throw new Error('Services are installed on macOS and Linux')
  const output = (command: string, args: string[]): string | undefined => {
    try {
      return String(
        exec(command, args, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      ).trim()
    } catch {
      return undefined
    }
  }
  return {
    platform,
    euid: process.geteuid?.() ?? -1,
    env: process.env,
    user(name): { uid: number; gid: number; home: string } | undefined {
      if (!/^[a-z_][a-z0-9_.-]*$/i.test(name)) return undefined
      const uid = output('id', ['-u', name])
      const gid = output('id', ['-g', name])
      if (uid == null || gid == null) return undefined
      const home =
        platform === 'darwin'
          ? output('dscl', ['.', '-read', `/Users/${name}`, 'NFSHomeDirectory'])
              ?.split(':')[1]
              ?.trim()
          : output('getent', ['passwd', name])?.split(':')[5]
      if (home == null || home === '') return undefined
      return { uid: Number(uid), gid: Number(gid), home }
    },
    createSystemUser(name, home, groups): void {
      exec(
        'useradd',
        [
          '--system',
          '--create-home',
          '--home-dir',
          home,
          '--shell',
          '/usr/sbin/nologin',
          ...(groups.length === 0 ? [] : ['--groups', groups.join(',')]),
          name,
        ],
        { stdio: 'ignore' },
      )
    },
    groupExists: (name) => output('getent', ['group', name]) != null,
    writeFile(file, content, owner, mode): void {
      writeFileSync(file, content, { mode })
      chmodSync(file, mode)
      chownSync(file, owner.uid, owner.gid)
    },
    removeFile: (file) => rmSync(file, { force: true }),
    changeable: (program) => programChangeable(program),
    makeDirectory(dir, owner, mode): void {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode })
      chmodSync(dir, mode)
      chownSync(dir, owner.uid, owner.gid)
    },
    run(command, args, allowFailure = false): void {
      try {
        exec(command, args, {
          encoding: 'utf8',
          stdio: ['ignore', 'ignore', 'pipe'],
        })
      } catch (error) {
        if (!allowFailure) {
          // The command's own words say why (launchctl's "Bootstrap failed: 5").
          const stderr = String(
            (error as { stderr?: unknown }).stderr ?? '',
          ).trim()
          throw new Error(
            `${[command, ...args].join(' ')} failed: ${stderr === '' ? (error as Error).message : stderr}`,
          )
        }
      }
      // bootout returns, or fails, while the job still ends. Until it has, the
      // bootstrap that follows fails with "Bootstrap failed: 5".
      if (command === 'launchctl' && args[0] === 'bootout')
        for (
          const until = Date.now() + UNLOAD_WAIT_MS;
          output(command, ['print', args[1]!]) != null && Date.now() < until;

        )
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    },
  }
}

export const HELPER_LABEL = 'app.mason.helper'

/** What a worker without the privileged helper does not do. */
export const WITHOUT_HELPER =
  'it installs no Xcode, simulator runtime, Homebrew, Tart, Docker or system package, changes no system setting, sets up no Proxmox, and an install outside its user’s home takes no release from the master'

/** What a person runs to give a worker its helper: `inMaster` is a master's own worker, which has no service of its own. */
export const helperCommand = (inMaster: boolean): string =>
  inMaster
    ? 'sudo masond master --install --worker'
    : 'sudo masond worker --install'

/** Why a system install without the helper takes no release from the master, and what to run. */
export const noHelperForRelease = (inMaster: boolean): string =>
  `This worker has no privileged helper, which installs the master’s releases on it. Run ${helperCommand(inMaster)} on it, with the options the ${
    inMaster ? 'master' : 'worker'
  } was installed with`

/**
 * Installs the privileged helper as a root LaunchDaemon (macOS) or systemd
 * unit (Linux) serving the given user's Mason service. Root runs it only
 * from files that root alone can change: with others there is none, one
 * installed before goes, and `notice` says why and what to do.
 */
export function installHelperService(
  request: Pick<ServiceRequest, 'user' | 'program'>,
  system: ServiceSystem,
): { label: string; file: string; notice?: string } {
  const user = serviceUser(
    {
      role: 'worker',
      program: request.program,
      args: [],
      ...(request.user == null ? {} : { user: request.user }),
    },
    system,
  )
  const found = system.changeable(request.program)
  if (found != null)
    return {
      ...removeHelperService(system),
      notice: `The worker runs, but without its privileged helper: ${notForRoot(found)}. Without the helper, ${WITHOUT_HELPER}. ${thenAgain(found, request.program)}`,
    }
  const command = [...request.program, 'helper', '--user', user.name]
  const root = { uid: 0, gid: 0 }
  if (system.platform === 'darwin') {
    const file = helperUnit('darwin')
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${HELPER_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${command.map((word) => `    <string>${xml(word)}</string>`).join('\n')}
  </array>
  <key>UserName</key><string>root</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Library/Logs/mason-helper.log</string>
  <key>StandardErrorPath</key><string>/Library/Logs/mason-helper.log</string>
</dict>
</plist>
`
    system.writeFile(file, plist, root, 0o644)
    system.run('launchctl', ['bootout', `system/${HELPER_LABEL}`], true)
    system.run('launchctl', ['enable', `system/${HELPER_LABEL}`])
    system.run('launchctl', ['bootstrap', 'system', file])
    return { label: HELPER_LABEL, file }
  }
  const file = helperUnit('linux')
  const content = `[Unit]
Description=Mason privileged helper for ${user.name}

[Service]
ExecStart=${command.map(systemdWord).join(' ')}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`
  system.writeFile(file, content, root, 0o644)
  system.run('systemctl', ['daemon-reload'])
  system.run('systemctl', ['enable', 'mason-helper'])
  system.run('systemctl', ['restart', 'mason-helper'])
  return { label: 'mason-helper', file }
}

/** Stops and removes the helper; its stored master key goes with it. */
export function uninstallHelperService(
  system: ServiceSystem,
  keyFile: string,
): { label: string; file: string } {
  if (system.euid !== 0)
    throw new Error('Removing a service needs root: run it with sudo')
  system.removeFile(keyFile)
  return removeHelperService(system)
}

/** Stops and removes the helper's service alone. */
function removeHelperService(system: ServiceSystem): {
  label: string
  file: string
} {
  if (system.platform === 'darwin') {
    const file = helperUnit('darwin')
    system.run('launchctl', ['bootout', `system/${HELPER_LABEL}`], true)
    system.removeFile(file)
    return { label: HELPER_LABEL, file }
  }
  const file = helperUnit('linux')
  system.run('systemctl', ['disable', '--now', 'mason-helper'], true)
  system.removeFile(file)
  system.run('systemctl', ['daemon-reload'])
  return { label: 'mason-helper', file }
}
