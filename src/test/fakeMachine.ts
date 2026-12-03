import { spawn } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer, type Server as NetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sshKeyPair } from '../master/relay/onward.js'
import ssh2 from 'ssh2'

const { Server, utils } = ssh2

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
 * directory that stands for `/root`.
 */
export class FakeMachine {
  readonly dir: string
  /** Every command run, as given. */
  readonly commands: string[] = []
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
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      socket.on('error', () => undefined)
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
      client.on('session', (accept) => {
        const session = accept()
        session.on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec()
          this.commands.push(info.command)
          const child = spawn(
            'bash',
            ['-c', info.command.replaceAll('/root/', `${this.dir}/`)],
            {
              cwd: this.dir,
              env: { PATH: process.env.PATH, HOME: this.dir },
              detached: true,
            },
          )
          child.stdout.pipe(stream, { end: false })
          child.stderr.pipe(stream.stderr, { end: false })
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
            else stream.exit(signal ?? 'KILL', false, '')
            stream.end()
          })
        })
        session.on('signal', (acceptSignal) => acceptSignal?.())
      })
    })
    this.servers.set(hostKey, server)
    return server
  }

  async close(): Promise<void> {
    this.drop()
    await new Promise<void>((resolve) => this.listener?.close(() => resolve()))
    rmSync(this.dir, { recursive: true, force: true })
  }
}
