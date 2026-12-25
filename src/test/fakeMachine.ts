import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import {
  connect,
  createServer,
  type Server as NetServer,
  type Socket,
} from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sshKeyPair } from '../master/relay/onward.js'
import ssh2, { type PseudoTtyInfo, type ServerChannel } from 'ssh2'

const { Server, utils } = ssh2

/** OpenSSH's sftp-server, where macOS and Debian put it. */
const SFTP_SERVER = [
  '/usr/libexec/sftp-server',
  '/usr/lib/openssh/sftp-server',
  '/usr/lib/sftp-server',
].find((file) => existsSync(file))

/** The lines of a heredoc `cat > <target> <<'MARKER'` in a bootstrap script. */
export function bootstrapFile(script: string, target: string): string {
  const match = new RegExp(
    `cat > ${target.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} <<'(\\w+)'\\n([\\s\\S]*?)\\n\\1\\n`,
  ).exec(script)
  if (match == null) throw new Error(`The bootstrap writes no ${target}`)
  return match[2]!
}

/**
 * A test machine in process: an ssh2 server on 127.0.0.1 that starts with
 * an image's own host key, as a droplet's sshd does, and takes the master's
 * host key and authorized key from the bootstrap script (`bootstrap`, or
 * later with `hold`). Root's commands run with bash in a temporary
 * directory that stands for `/root`; a shell is bash reading the channel,
 * sftp is OpenSSH's sftp-server in that directory, and `direct-tcpip`
 * connects on 127.0.0.1.
 */
export class FakeMachine {
  readonly dir: string
  /** Every command run, as given. */
  readonly commands: string[] = []
  /** Every pty asked for, and every window change after it. */
  readonly ptys: Array<Pick<PseudoTtyInfo, 'term' | 'rows' | 'cols'>> = []
  /** The environment each session asked to pass. */
  readonly envs: Array<Record<string, string>> = []
  /** Every `direct-tcpip` opened: `host:port`. */
  readonly forwards: string[] = []
  /** How many SSH connections were made. */
  connections = 0
  /**
   * Commands that do not run as given: `fail` exits 1; `hang` never ends
   * until its channel is closed; `deaf` never ends and never answers its
   * channel's signal or close, as a dead peer or a `sync` in
   * uninterruptible sleep under OpenSSH does.
   */
  readonly overrides = new Map<string, 'fail' | 'hang' | 'deaf'>()
  /** Refuses every new connection, as a machine that is off does. */
  down = false
  /** Takes every new connection and never answers it, as a hung machine does. */
  mute = false
  port = 0
  private listener: NetServer | undefined
  private readonly image = sshKeyPair()
  private pinned: { hostKey: string; authorized: string } | undefined
  /** Keeps the image's host key after the bootstrap, until `release`. */
  private held = false
  private readonly sockets = new Set<Socket>()
  private servers = new Map<string, InstanceType<typeof Server>>()

  constructor() {
    this.dir = mkdtempSync(
      path.join(realpathSync(process.env.MASON_TEST_ROOT ?? tmpdir()), 'tm-'),
    )
  }

  async start(): Promise<void> {
    this.listener = createServer((socket) => {
      if (this.down) {
        socket.destroy()
        return
      }
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      socket.on('error', () => undefined)
      if (this.mute) return
      const key =
        this.pinned != null && !this.held
          ? this.pinned.hostKey
          : this.image.private
      this.server(key).injectSocket(socket)
    })
    await new Promise<void>((resolve) =>
      this.listener!.listen(0, '127.0.0.1', resolve),
    )
    this.port = (this.listener.address() as { port: number }).port
  }

  /** Applies a bootstrap script's key lines, as the script would on a real machine. */
  bootstrap(script: string, options: { hold?: boolean } = {}): void {
    this.pinned = {
      hostKey: bootstrapFile(script, '/etc/ssh/ssh_host_ed25519_key'),
      authorized: bootstrapFile(script, '/root/.ssh/authorized_keys'),
    }
    this.held = options.hold === true
  }

  /** The image's host key gives way to the pinned one. */
  release(): void {
    this.held = false
  }

  /** Changes the host key, as a machine that was replaced would. */
  rekey(): void {
    if (this.pinned != null) this.pinned.hostKey = sshKeyPair().private
  }

  /** Ends every open connection. */
  drop(): void {
    for (const socket of this.sockets) socket.destroy()
  }

  private server(hostKey: string): InstanceType<typeof Server> {
    let server = this.servers.get(hostKey)
    if (server != null) return server
    server = new Server({ hostKeys: [hostKey] }, (client) => {
      client.on('error', () => undefined)
      client.on('authentication', (ctx) => {
        const allowed =
          this.pinned == null
            ? undefined
            : utils.parseKey(this.pinned.authorized)
        if (
          ctx.method !== 'publickey' ||
          ctx.username !== 'root' ||
          allowed == null ||
          allowed instanceof Error ||
          ctx.key.algo !== allowed.type ||
          !ctx.key.data.equals(allowed.getPublicSSH())
        ) {
          ctx.reject(['publickey'])
          return
        }
        if (ctx.signature == null) {
          ctx.accept()
          return
        }
        if (allowed.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true)
          ctx.accept()
        else ctx.reject(['publickey'])
      })
      client.on('ready', () => {
        this.connections++
      })
      client.on('session', (accept) => {
        const session = accept()
        const env: Record<string, string> = {}
        this.envs.push(env)
        let child: ChildProcessWithoutNullStreams | undefined
        session.on('pty', (acceptPty, _reject, info) => {
          this.ptys.push({ term: info.term, rows: info.rows, cols: info.cols })
          acceptPty?.()
        })
        session.on('window-change', (acceptChange, _reject, info) => {
          this.ptys.push({ term: '', rows: info.rows, cols: info.cols })
          acceptChange?.()
        })
        session.on('env', (acceptEnv, _reject, info) => {
          env[info.key] = info.val
          acceptEnv?.()
        })
        session.on('exec', (acceptExec, _reject, info) => {
          this.commands.push(info.command)
          const override = this.overrides.get(info.command)
          if (override != null) {
            const stream = acceptExec()
            if (override === 'fail') {
              stream.exit(1)
              stream.end()
            } else if (override === 'deaf') {
              // Answers nothing more on this channel: no exit, no close.
              stream.close = (): typeof stream => stream
              stream.end = (): typeof stream => stream
            }
            return
          }
          child = this.run(
            acceptExec(),
            'bash',
            ['-c', info.command.replaceAll('/root/', `${this.dir}/`)],
            env,
          )
        })
        session.on('shell', (acceptShell) => {
          child = this.run(acceptShell(), 'bash', ['-s'], env)
        })
        session.on('subsystem', (acceptSubsystem, reject, info) => {
          if (info.name !== 'sftp' || SFTP_SERVER == null) {
            reject?.()
            return
          }
          child = this.run(acceptSubsystem(), SFTP_SERVER, ['-e'], env)
        })
        session.on('signal', (acceptSignal, _reject, info) => {
          acceptSignal?.()
          if (child?.pid != null)
            try {
              process.kill(-child.pid, `SIG${info.name}` as NodeJS.Signals)
            } catch {
              // Already gone.
            }
        })
      })
      client.on('tcpip', (acceptTcp, reject, info) => {
        this.forwards.push(`${info.destIP}:${info.destPort}`)
        const socket = connect(info.destPort, info.destIP)
        socket.once('error', () => reject?.())
        socket.once('connect', () => {
          const stream = acceptTcp()
          socket.pipe(stream).pipe(socket)
          socket.on('error', () => stream.close())
          stream.on('close', () => socket.destroy())
        })
      })
    })
    this.servers.set(hostKey, server)
    return server
  }

  /** Runs a program for a channel in the machine's directory, piping both ways. */
  private run(
    stream: ServerChannel,
    command: string,
    argv: string[],
    env: Record<string, string>,
  ): ChildProcessWithoutNullStreams {
    const child = spawn(command, argv, {
      cwd: this.dir,
      env: { PATH: process.env.PATH, HOME: this.dir, ...env },
      detached: true,
    })
    child.stdout.pipe(stream, { end: false })
    // The channel ends only once stderr has been written, as sshd does: ssh2
    // drops stderr still queued when the channel ends.
    child.stderr.pipe(stream.stderr)
    stream.stderr.on('error', () => undefined)
    const stderrWritten = new Promise<void>((resolve) =>
      stream.stderr.once('finish', resolve),
    )
    stream.pipe(child.stdin)
    child.stdin.on('error', () => undefined)
    stream.on('close', () => {
      if (child.exitCode == null && child.pid != null)
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
    })
    child.on('close', (code, signal) => {
      if (code != null) stream.exit(code)
      else stream.exit(signal?.replace(/^SIG/, '') ?? 'KILL', false, '')
      void stderrWritten.then(() => stream.end())
    })
    return child
  }

  async close(): Promise<void> {
    this.drop()
    await new Promise<void>((resolve) => this.listener?.close(() => resolve()))
    rmSync(this.dir, { recursive: true, force: true })
  }
}
