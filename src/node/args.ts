import { resolveDataDir } from './dataDir.js'
import type { NodeOptions, Role } from './serve.js'

export interface ParsedArgs {
  /** Positional words after the command. */
  positional: string[]
  /** `--name value` options; repeated options keep every value. */
  values: Map<string, string[]>
  /** `--flag` switches. */
  flags: Set<string>
}

/**
 * Parses `--name value` options and `--flag` switches. `valued` lists the
 * options that take a value; anything else starting with `--` must be in
 * `switches`.
 */
export function parseArgs(
  argv: string[],
  valued: readonly string[],
  switches: readonly string[],
): ParsedArgs {
  const out: ParsedArgs = {
    positional: [],
    values: new Map(),
    flags: new Set(),
  }
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!
    if (!word.startsWith('--')) {
      out.positional.push(word)
      continue
    }
    if (valued.includes(word)) {
      const value = argv[++i]
      if (value == null || value.startsWith('--'))
        throw new Error(`${word} needs a value`)
      out.values.set(word, [...(out.values.get(word) ?? []), value])
    } else if (switches.includes(word)) out.flags.add(word)
    else throw new Error(`Unknown option ${word}`)
  }
  return out
}

/** The single value of an option, or undefined. */
export function single(args: ParsedArgs, name: string): string | undefined {
  const values = args.values.get(name)
  if (values == null) return undefined
  if (values.length !== 1) throw new Error(`${name} may be given once`)
  return values[0]
}

export function port(
  value: string | undefined,
  name: string,
): number | undefined {
  if (value == null) return undefined
  const out = Number(value)
  if (!Number.isInteger(out) || out < 0 || out > 65535 || !/^\d+$/.test(value))
    throw new Error(`${name} must be a port number`)
  return out
}

/**
 * A worker's `--web-origin`: an `https` origin, no path, query or
 * credentials, as browsers will be sent to it.
 */
export function webOrigin(value: string): string {
  let url: URL | undefined
  try {
    url = new URL(value)
  } catch {
    url = undefined
  }
  if (
    url == null ||
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== ''
  )
    throw new Error(
      '--web-origin must be an https origin, such as https://worker.example.com',
    )
  return url.origin
}

/**
 * `--forward-ports <lo>-<hi>`: the node's range for lease-scoped port
 * forwards, integers with 1024 ≤ lo ≤ hi ≤ 65535.
 */
export function forwardPorts(value: string): string {
  const match = /^(\d{1,5})-(\d{1,5})$/.exec(value)
  const lo = Number(match?.[1])
  const hi = Number(match?.[2])
  if (match == null || lo < 1024 || hi > 65535 || lo > hi)
    throw new Error(
      '--forward-ports must be a range <lo>-<hi> with 1024 ≤ lo ≤ hi ≤ 65535, such as 41000-41999',
    )
  return `${lo}-${hi}`
}

const roleValued = [
  '--data',
  '--port',
  '--link-port',
  '--mesh-port',
  '--listen',
  '--link-listen',
  '--web-cert',
  '--web-key',
  '--web-origin',
  '--user',
  '--slots',
  '--pairing-file',
  '--forward-ports',
] as const
const roleSwitches = [
  '--web-plain',
  '--new-key',
  '--test-endpoints',
  '--install',
  '--uninstall',
  '--worker',
  '--vm-host',
] as const

export interface RoleCommand {
  options: NodeOptions
  install: boolean
  uninstall: boolean
  user?: string
  /** `--data` as given; an installed service resolves the default for its user. */
  dataFlag?: string
  /** Options to pass on to an installed service. */
  serviceArgs: string[]
  /** A cloud machine's pairing material, moved into the data directory. */
  pairingFile?: string
}

/** Parses `mason [master|worker|host] [options]`. */
export function parseRoleCommand(role: Role, argv: string[]): RoleCommand {
  const args = parseArgs(argv, roleValued, roleSwitches)
  if (args.positional.length !== 0)
    throw new Error(`Unexpected argument ${args.positional[0]}`)
  if (args.flags.has('--worker') && role !== 'master')
    throw new Error('--worker is only for a master')
  if (args.flags.has('--install') && args.flags.has('--uninstall'))
    throw new Error('Choose --install or --uninstall')
  if (args.values.has('--user') && !args.flags.has('--install'))
    throw new Error('--user is only for --install')
  const options: NodeOptions = {
    role,
    data: resolveDataDir(single(args, '--data')),
    // Every role runs its device engine, with the defaults.
    engine: {},
  }
  // A master on a new installation also runs its own worker; one made by
  // an earlier release runs a worker only with --worker.
  if (role === 'master') options.defaultWorker = true
  if (args.flags.has('--worker')) options.coWorker = true
  if (args.flags.has('--vm-host')) {
    if (role !== 'worker') throw new Error('--vm-host is for a worker')
    options.vmHostOnly = true
  }
  const portValue = port(single(args, '--port'), '--port')
  if (portValue != null) options.port = portValue
  const linkPort = port(single(args, '--link-port'), '--link-port')
  if (linkPort != null) options.linkPort = linkPort
  const meshPort = port(single(args, '--mesh-port'), '--mesh-port')
  if (meshPort != null) options.meshPort = meshPort
  for (const [flag, key] of [
    ['--listen', 'listen'],
    ['--link-listen', 'linkListen'],
    ['--web-cert', 'webCert'],
    ['--web-key', 'webKey'],
  ] as const) {
    const value = single(args, flag)
    if (value != null) options[key] = value
  }
  const forward = single(args, '--forward-ports')
  if (forward != null) {
    if (role === 'host')
      throw new Error('--forward-ports is for a master or a worker')
    options.forwardPorts = forwardPorts(forward)
  }
  const slots = single(args, '--slots')
  if (slots != null) {
    if (!/^\d+$/.test(slots) || Number(slots) < 1 || Number(slots) > 64)
      throw new Error('--slots is 1–64')
    options.slots = Number(slots)
  }
  if (args.flags.has('--web-plain')) options.webPlain = true
  const origin = single(args, '--web-origin')
  if (origin != null) {
    if (role !== 'worker') throw new Error('--web-origin is for a worker')
    options.webOrigin = webOrigin(origin)
  }
  // A worker's session cookie is Secure, so a browser sent to a plain
  // http address never keeps it: a plain listener sits behind a terminator,
  // whose https origin the worker reports instead.
  if (role === 'worker' && options.webPlain && options.webOrigin == null)
    throw new Error(
      '--web-plain on a worker needs --web-origin, the https origin its TLS terminator serves',
    )
  if (args.flags.has('--new-key')) options.newKey = true
  if (args.flags.has('--test-endpoints')) options.testEndpoints = true
  const serviceArgs: string[] = []
  for (const name of [
    '--port',
    '--link-port',
    '--mesh-port',
    '--listen',
    '--link-listen',
    '--web-cert',
    '--web-key',
    '--web-origin',
    '--slots',
    '--forward-ports',
  ])
    for (const value of args.values.get(name) ?? [])
      serviceArgs.push(name, value)
  for (const name of [
    '--web-plain',
    '--test-endpoints',
    '--worker',
    '--vm-host',
  ])
    if (args.flags.has(name)) serviceArgs.push(name)
  const user = single(args, '--user')
  const dataFlag = single(args, '--data')
  const pairingFile = single(args, '--pairing-file')
  if (pairingFile != null && role !== 'worker' && role !== 'host')
    throw new Error('--pairing-file is for a worker or a host')
  return {
    ...(pairingFile == null ? {} : { pairingFile }),
    options,
    ...(dataFlag == null ? {} : { dataFlag }),
    install: args.flags.has('--install'),
    uninstall: args.flags.has('--uninstall'),
    ...(user == null ? {} : { user }),
    serviceArgs,
  }
}
