import { execFile, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import ssh2, {
  type AuthMethod,
  type Client as SshClient,
  type ParsedKey,
  type PublicKeyAuthMethod,
} from 'ssh2'
import { certKey } from '../master/relay/sshCert.js'

const { Client, utils } = ssh2

/** Which machine, through which `mason`, as which key. */
export interface ProxyClientOptions {
  /** The machine id. */
  id: string
  /** The `mason` target; its relay host key is pinned from the store. */
  target?: string
  keyFile?: string
  /** The `mason` binary: `MASON_BIN`, else `mason` on the path. */
  mason?: string
  /** The environment `mason` runs with; its `HOME` holds `~/.mason/ssh`. */
  env?: NodeJS.ProcessEnv
}

/** ssh2's `authHandler` for one key: a certificate key from `certKey`. */
export const certAuth = (username: string, key: ParsedKey): AuthMethod[] => {
  const method: PublicKeyAuthMethod = { type: 'publickey', username, key }
  return [method]
}

/** The remote options both `mason ssh` calls get. */
const flags = (options: ProxyClientOptions): string[] => [
  ...(options.target == null ? [] : ['--target', options.target]),
  ...(options.keyFile == null
    ? []
    : ['--key-file', path.resolve(options.keyFile)]),
]

const masonOf = (options: ProxyClientOptions): string =>
  options.mason ?? process.env.MASON_BIN ?? 'mason'

/** `mason ssh --ensure-cert`: the certificate's path, or the reason it has none. */
async function ensureCert(options: ProxyClientOptions): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    execFile(
      masonOf(options),
      ['ssh', '--ensure-cert', ...flags(options), options.id],
      { env: options.env ?? process.env },
      (error, stdout, stderr) => {
        const file = stdout.trim()
        if (error != null || file === '')
          reject(
            new Error(
              stderr.trim() === ''
                ? `mason ssh --ensure-cert got no certificate${error == null ? '' : `: ${error.message}`}`
                : stderr.trim(),
            ),
          )
        else resolve(file)
      },
    )
  })
}

/** The relay host keys the store pins, for the target or any. */
function pinned(dir: string, target: string | undefined): Buffer[] {
  let lines: string[]
  try {
    lines = readFileSync(path.join(dir, 'known_hosts'), 'utf8').split('\n')
  } catch {
    return []
  }
  return lines.flatMap((line) => {
    const [alias, ...key] = line.trim().split(/\s+/)
    if (alias == null || key.length < 2) return []
    if (target != null && alias !== `mason-relay-${target}`) return []
    const parsed = utils.parseKey(key.join(' '))
    return parsed instanceof Error ? [] : [parsed.getPublicSSH()]
  })
}

/**
 * A Node `ssh2` client to a test machine through `mason ssh --proxy`:
 * the certificate `mason ssh --ensure-cert` prints, the store's private
 * key wrapped to offer it, the relay's host key pinned from the store.
 */
export async function connectThroughMason(
  options: ProxyClientOptions,
): Promise<SshClient> {
  const env = options.env ?? process.env
  const certFile = await ensureCert(options)
  const dir = path.dirname(path.dirname(path.dirname(path.dirname(certFile))))
  const key = certKey(
    readFileSync(path.join(dir, 'id_ed25519')),
    readFileSync(certFile, 'utf8'),
  )
  const hostKeys = pinned(dir, options.target)
  const child = spawn(
    masonOf(options),
    ['ssh', '--proxy', ...flags(options), options.id],
    { env, stdio: ['pipe', 'pipe', 'inherit'] },
  )
  const sock = Duplex.from({ readable: child.stdout, writable: child.stdin })
  const client = new Client()
  return await new Promise<SshClient>((resolve, reject) => {
    client.once('ready', () => resolve(client))
    client.once('error', (error) => {
      child.kill()
      reject(error)
    })
    client.on('close', () => child.kill())
    client.connect({
      sock,
      username: options.id,
      authHandler: certAuth(options.id, key),
      hostVerifier: (presented: Buffer): boolean =>
        hostKeys.some((known) => known.equals(presented)),
    })
  })
}

/** Runs a command on a connected client: its output and exit status. */
export async function run(
  client: SshClient,
  command: string,
): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  return await new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error != null) {
        reject(error)
        return
      }
      let stdout = ''
      let stderr = ''
      let code: number | undefined
      stream.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
      stream.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
      stream.on('exit', (status: number | null) => {
        if (status != null) code = status
      })
      stream.on('close', () => resolve({ stdout, stderr, code }))
    })
  })
}

/** `node lib/test/ssh2ProxyClient.js [--target t] [--key-file f] [--mason m] <id> <command>` */
export async function main(argv: string[]): Promise<number> {
  const options: Partial<ProxyClientOptions> = {}
  const words: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!
    if (word === '--target') options.target = argv[++i]
    else if (word === '--key-file') options.keyFile = argv[++i]
    else if (word === '--mason') options.mason = argv[++i]
    else words.push(word)
  }
  const [id, ...command] = words
  if (id == null || command.length === 0) {
    process.stderr.write(
      'usage: ssh2ProxyClient [--target t] [--key-file f] [--mason m] <id> <command>\n',
    )
    return 2
  }
  const client = await connectThroughMason({ ...options, id })
  try {
    const out = await run(client, command.join(' '))
    process.stdout.write(out.stdout)
    process.stderr.write(out.stderr)
    return out.code ?? 255
  } finally {
    client.end()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error: Error) => {
      process.stderr.write(`ssh2ProxyClient: ${error.message}\n`)
      process.exitCode = 1
    },
  )
