import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { Duplex } from 'node:stream'
import ssh2, {
  type AuthContext,
  type Client as SshClient,
  type ClientChannel,
  type Connection,
  type PseudoTtyInfo,
  type ServerChannel,
} from 'ssh2'
import type { MasterDatabase } from '../database.js'
import type { MasterKeys } from '../keys.js'
import type { TestMachines } from '../machines/machines.js'
import { can } from '../permissions.js'
import type { Actor } from '../roles.js'
import type { RelayRecords, RelayTransport, SessionRecord } from './records.js'
import type { IssuedCertificate, SshCa, SshCaSetting } from './sshCa.js'
import {
  CERT_ALGO,
  certificateProblem,
  fingerprint,
  parseCertificate,
  signatureMatches,
} from './sshCert.js'

const { Server } = ssh2

/** The only environment a client may pass on. */
const ENV = /^(LANG|LC_[A-Z_]+|TERM)$/

/** How a stream reached the relay. */
export interface AcceptInfo {
  transport: RelayTransport
  /** The client's address, as the transport saw it. */
  address: string
  /** The machine the transport named (the WebSocket's `:id`): the username must equal it. */
  machine?: string
  /** Why that machine cannot be reached now: every login is refused. */
  away?: string
}

/** One authenticated client connection. */
interface Live {
  record: SessionRecord
  keyId: string
  client: Connection
  stream: Duplex
  /** The machine's onward connection, held for this client while it is open. */
  onward?: Promise<SshClient>
  /** Ends the hold on the onward connection. */
  release: () => void
  released: Promise<void>
  ended: boolean
}

export interface SshRelayOptions {
  database: MasterDatabase
  keys: MasterKeys
  machines: TestMachines
  ca: SshCa
  records: RelayRecords
  /**
   * Why a machine cannot be reached now (an outbound machine whose agent
   * is away), or undefined. A client of such a machine meets the sentence
   * in the banner and is refused.
   */
  away?: (machine: string) => string | undefined
  log?: (line: string) => void
}

/**
 * The master's SSH relay: one ssh2 server, never on TCP, fed by the
 * transports (the master's WebSocket, the host's link, in process). It
 * accepts only a certificate its CA signed for the machine named as the
 * user, re-checks the machine and the credential at every connection and
 * whenever a key or an account changes, and bridges each channel to the
 * machine's onward connection.
 */
export class SshRelay {
  private readonly live = new Set<Live>()
  /** When a client's session last opened or carried a byte, by machine. */
  private readonly traffic = new Map<string, number>()
  private readonly listener = (entity: string): void => {
    if (entity === 'key' || entity === 'account') this.recheck()
  }
  private readonly held = (id: string): void => {
    for (const live of [...this.live])
      if (live.record.machine === id) this.end(live)
  }
  private readonly destroying = (id: string): void => {
    this.held(id)
    this.traffic.delete(id)
  }

  constructor(private readonly options: SshRelayOptions) {
    options.database.listeners.add(this.listener)
    options.machines.on('destroying', this.destroying)
    // A snapshot or restore that holds a machine ends its sessions too.
    options.machines.on('held', this.held)
  }

  private now(): number {
    return this.options.database.now()
  }

  /**
   * When a client's session on a machine last opened, or carried a byte
   * either way in a shell, a command, sftp or a forwarded channel; undefined
   * when none has since the master started. SSH's own keepalives, the
   * master's own connection and the mesh's links do not count.
   */
  trafficAt(machine: string): number | undefined {
    return this.traffic.get(machine)
  }

  /** Counts a session's bytes, and when they passed. */
  private carried(
    live: Live,
    way: 'bytesIn' | 'bytesOut',
    bytes: number,
  ): void {
    live.record[way] += bytes
    this.active(live)
  }

  private active(live: Live): void {
    // What a session being ended still delivers is not use.
    if (!live.ended) this.traffic.set(live.record.machine, this.now())
  }

  /**
   * Takes one client stream. With no CA yet no certificate exists, so the
   * stream is closed at once.
   */
  accept(stream: Duplex, info: AcceptInfo): void {
    stream.on('error', () => undefined)
    const ca = this.options.ca.stored()
    if (ca == null) {
      stream.destroy()
      return
    }
    const away =
      info.machine == null ? undefined : this.options.away?.(info.machine)
    const server = new Server(
      {
        hostKeys: [ca.hostPrivateKey],
        ident: 'mason-relay',
        ...(away == null ? {} : { banner: `${away}\r\n` }),
      },
      (client) => {
        this.serve(client, stream, { ...info, away }, ca)
      },
    )
    server.injectSocket(stream as Socket)
  }

  /** One end of an in-process stream the relay serves; P12's `stage.ssh` and the tests use it. */
  connect(machineId: string): Duplex {
    const [client, relay] = streamPair()
    this.accept(relay, {
      transport: 'in-process',
      address: 'in-process',
      machine: machineId,
    })
    return client
  }

  /**
   * A `direct-tcpip` stream to `host:port` on the machine, over its onward
   * connection, for the cluster mesh's links to a machine no peer can dial.
   * Refused for a machine that is not live.
   */
  async forward(
    machineId: string,
    port: number,
    host = '127.0.0.1',
  ): Promise<Duplex> {
    return await new Promise<Duplex>((resolve, reject) => {
      this.options.machines
        .connect(machineId, async (onward) => {
          const channel = await new Promise<ClientChannel>((done, fail) => {
            onward.forwardOut('127.0.0.1', 0, host, port, (error, stream) => {
              if (error != null) fail(error)
              else done(stream)
            })
          })
          resolve(channel)
          await once(channel, 'close')
        })
        .catch(reject)
    })
  }

  /**
   * Whether a principal may still reach a machine: the machine is live,
   * the key exists and is neither revoked nor expired, and its actor (cut
   * to its creator's current role) leases the machine as its owner or
   * manages every machine.
   */
  private allowed(principal: string, machine: string): Actor | undefined {
    const match = /^key:(.+)$/.exec(principal)
    if (match == null) return undefined
    const key = this.options.keys.get(match[1]!)
    if (
      key == null ||
      key.revoked ||
      (key.expiresAt != null && key.expiresAt <= this.now())
    )
      return undefined
    let actor: Actor
    try {
      actor = this.options.keys.actor(key)
    } catch {
      return undefined
    }
    return this.reaches(actor, machine) ? actor : undefined
  }

  /**
   * Whether an actor may reach a machine through the relay: the machine is
   * live, and the actor leases it as its owner or manages every machine.
   * An SSH session and a node paired at `machine:<id>` both need it.
   */
  reaches(actor: Actor, machine: string): boolean {
    const row = this.options.machines.row(machine)
    if (row == null || (row.state !== 'ready' && row.state !== 'init-failed'))
      return false
    const leases = can(actor, 'testMachines.lease') && row.owner === actor.label
    return leases || can(actor, 'testMachines.manage')
  }

  /**
   * Whether a publickey request may log in: an ed25519 user certificate
   * the CA signed for the user, inside its window, with an issued and
   * unrevoked serial for this machine and this key, and a credential that
   * still holds. Answers the principal, or undefined.
   */
  private authorize(
    ctx: AuthContext,
    info: AcceptInfo,
    ca: SshCaSetting,
  ): { principal: string; keyId: string; machine: string } | undefined {
    if (
      info.away != null ||
      ctx.method !== 'publickey' ||
      ctx.key.algo !== CERT_ALGO
    )
      return undefined
    const machine = ctx.username
    if (info.machine != null && machine !== info.machine) return undefined
    let cert
    try {
      cert = parseCertificate(ctx.key.data)
    } catch {
      return undefined
    }
    if (
      certificateProblem(cert, {
        caPublicKey: ca.publicKey,
        principal: machine,
        now: this.now(),
      }) != null
    )
      return undefined
    const row = this.options.ca.row(cert.serial)
    if (
      row == null ||
      row.revoked_at != null ||
      row.machine !== machine ||
      row.key_fingerprint !== fingerprint(cert.keyBlob)
    )
      return undefined
    if (
      ctx.signature != null &&
      !signatureMatches(cert, ctx.blob!, ctx.signature)
    )
      return undefined
    const actor = this.allowed(row.principal, machine)
    if (actor == null) return undefined
    return { principal: row.principal, keyId: actor.keyId ?? '', machine }
  }

  private serve(
    client: Connection,
    stream: Duplex,
    info: AcceptInfo,
    ca: SshCaSetting,
  ): void {
    let principal:
      | { principal: string; keyId: string; machine: string }
      | undefined
    let live: Live | undefined
    client.on('error', () => undefined)
    client.on('authentication', (ctx) => {
      const allowed = this.authorize(ctx, info, ca)
      if (allowed == null) {
        ctx.reject(['publickey'])
        return
      }
      // A key check (no signature yet) is answered; the signed request logs in.
      if (ctx.method === 'publickey' && ctx.signature != null)
        principal = allowed
      ctx.accept()
    })
    client.on('ready', () => {
      if (principal == null) {
        client.end()
        return
      }
      let release!: () => void
      const released = new Promise<void>((resolve) => (release = resolve))
      live = {
        record: {
          id: `ssh-${randomBytes(6).toString('hex')}`,
          principal: principal.principal,
          machine: principal.machine,
          transport: info.transport,
          address: info.address,
          start: this.now(),
          bytesIn: 0,
          bytesOut: 0,
          forwards: [],
        },
        keyId: principal.keyId,
        client,
        stream,
        release,
        released,
        ended: false,
      }
      this.live.add(live)
      this.active(live)
      try {
        this.options.records.sessionStart({ ...live.record })
      } catch (error) {
        this.options.log?.(
          `The SSH session record failed: ${(error as Error).message}`,
        )
      }
      this.channels(live)
    })
    client.on('close', () => {
      if (live == null) return
      this.live.delete(live)
      live.ended = true
      live.release()
      live.record.end = this.now()
      try {
        this.options.records.sessionEnd({
          ...live.record,
          forwards: live.record.forwards.map((forward) => ({ ...forward })),
        })
      } catch (error) {
        this.options.log?.(
          `The SSH session record failed: ${(error as Error).message}`,
        )
      }
    })
  }

  /**
   * The machine's onward connection, held for this client until it ends.
   * A failed connect is not kept: the client's next channel tries again.
   */
  private async onward(live: Live): Promise<SshClient> {
    if (live.onward == null) {
      const pending = new Promise<SshClient>((resolve, reject) => {
        this.options.machines
          .connect(live.record.machine, async (onward) => {
            resolve(onward)
            const lost = (): void => this.end(live)
            onward.once('close', lost)
            await live.released
            onward.off('close', lost)
          })
          .catch(reject)
      })
      live.onward = pending
      // Only a connect that never opened rejects; one lost later ends the client.
      pending.catch(() => {
        if (live.onward === pending) live.onward = undefined
      })
    }
    return await live.onward
  }

  /** Every channel a client opens, bridged to the machine. */
  private channels(live: Live): void {
    const { client } = live
    client.on('session', (acceptSession) => {
      const session = acceptSession()
      let pty: PseudoTtyInfo | undefined
      const env: Record<string, string> = {}
      let channel: ClientChannel | undefined
      /** A window change after the request, before the machine's channel opened. */
      let window:
        | { rows: number; cols: number; height: number; width: number }
        | undefined
      session.on('pty', (accept, _reject, info) => {
        pty = info
        accept?.()
      })
      session.on('window-change', (accept, _reject, info) => {
        const { rows, cols, height, width } = info
        if (channel != null) channel.setWindow(rows, cols, height, width)
        else window = { rows, cols, height, width }
        accept?.()
      })
      session.on('env', (accept, reject, info) => {
        if (ENV.test(info.key)) {
          env[info.key] = info.val
          accept?.()
        } else reject?.()
      })
      session.on('signal', (accept, _reject, info) => {
        channel?.signal(info.name)
        accept?.()
      })
      session.on('auth-agent', (_accept, reject) => reject?.())
      session.on('x11', (_accept, reject) => reject?.())
      const terminal = (): PseudoTtyInfo | undefined => {
        // A change before the request is the terminal's size.
        const tty = pty == null ? undefined : { ...pty, ...window }
        window = undefined
        return tty
      }
      const start = (
        server: ServerChannel,
        open: (
          onward: SshClient,
          done: (error: Error | undefined, stream: ClientChannel) => void,
        ) => void,
      ): void => {
        this.onward(live).then(
          (onward) => {
            open(onward, (error, opened) => {
              if (error != null) {
                this.fail(server, error)
                return
              }
              channel = opened
              if (window != null)
                opened.setWindow(
                  window.rows,
                  window.cols,
                  window.height,
                  window.width,
                )
              this.bridge(live, server, opened)
            })
          },
          (error: Error) => this.fail(server, error),
        )
      }
      session.on('shell', (accept) => {
        const server = accept()
        const tty = terminal()
        start(server, (onward, done) => {
          onward.shell(
            tty == null ? false : ttyOptions(tty),
            { env },
            (error, stream) => done(error ?? undefined, stream),
          )
        })
      })
      session.on('exec', (accept, _reject, info) => {
        const server = accept()
        const tty = terminal()
        start(server, (onward, done) => {
          onward.exec(
            info.command,
            { env, ...(tty == null ? {} : { pty: ttyOptions(tty) }) },
            (error, stream) => done(error ?? undefined, stream),
          )
        })
      })
      session.on('subsystem', (accept, reject, info) => {
        if (info.name !== 'sftp') {
          reject?.()
          return
        }
        const server = accept()
        start(server, (onward, done) => {
          onward.subsys('sftp', (error, stream) =>
            done(error ?? undefined, stream),
          )
        })
      })
    })
    client.on('tcpip', (accept, reject, info) => {
      this.onward(live).then(
        (onward) => {
          onward.forwardOut(
            info.srcIP,
            info.srcPort,
            info.destIP,
            info.destPort,
            (error, remote) => {
              if (error != null) {
                reject?.()
                return
              }
              const local = accept()
              const forward = {
                host: info.destIP,
                port: info.destPort,
                bytes: 0,
              }
              live.record.forwards.push(forward)
              local.on('data', (chunk: Buffer) => {
                forward.bytes += chunk.length
                this.carried(live, 'bytesIn', chunk.length)
              })
              remote.on('data', (chunk: Buffer) => {
                forward.bytes += chunk.length
                this.carried(live, 'bytesOut', chunk.length)
              })
              local.pipe(remote).on('error', () => undefined)
              remote.pipe(local).on('error', () => undefined)
              local.on('close', () => remote.close())
              remote.on('close', () => local.close())
            },
          )
        },
        () => reject?.(),
      )
    })
    // Remote forwarding is refused; so are agent and X11 (above).
    client.on('request', (_accept, reject) => reject?.())
  }

  /** One session channel bridged both ways, its exit status passed back. */
  private bridge(
    live: Live,
    server: ServerChannel,
    onward: ClientChannel,
  ): void {
    server.on('data', (chunk: Buffer) => {
      this.carried(live, 'bytesIn', chunk.length)
    })
    onward.on('data', (chunk: Buffer) => {
      this.carried(live, 'bytesOut', chunk.length)
    })
    onward.stderr.on('data', (chunk: Buffer) => {
      this.carried(live, 'bytesOut', chunk.length)
    })
    server.pipe(onward).on('error', () => undefined)
    onward.pipe(server, { end: false })
    // stderr is ended on its own, and the channel only once it has finished:
    // ssh2 drops what is still queued on stderr (the client's window full)
    // when the channel ends, which would cut the tail of a failing command.
    onward.stderr.pipe(server.stderr)
    server.stderr.on('error', () => undefined)
    let closed = false
    let stderrWritten = false
    const end = (): void => {
      if (closed && stderrWritten) server.end()
    }
    server.stderr.once('finish', () => {
      stderrWritten = true
      end()
    })
    onward.on(
      'exit',
      (
        code: number | null,
        signal?: string,
        coreDumped?: boolean,
        description?: string,
      ) => {
        if (code != null) server.exit(code)
        else if (signal != null)
          server.exit(signal, coreDumped === true, description ?? '')
      },
    )
    onward.on('close', () => {
      closed = true
      end()
    })
    server.on('close', () => onward.close())
  }

  /** A channel that could not be opened on the machine: the reason, and exit 255. */
  private fail(server: ServerChannel, error: Error): void {
    server.stderr.write(`mason: ${error.message}\r\n`)
    server.exit(255)
    server.end()
  }

  /** Ends a client connection. */
  private end(live: Live): void {
    if (live.ended) return
    live.ended = true
    live.client.end()
    // A transport that does not end with the client is closed shortly after.
    setTimeout(() => live.stream.destroy(), 1000).unref()
  }

  /** Re-checks each live connection's credential, ending the ones that no longer hold. */
  private recheck(): void {
    for (const live of [...this.live])
      if (this.allowed(live.record.principal, live.record.machine) == null)
        this.end(live)
  }

  /** Records an issued certificate, after the trade audited it. */
  certificateIssued(record: IssuedCertificate): void {
    this.options.records.certificate(record)
  }

  /** Ends every connection and stops listening for changes. */
  stop(): void {
    this.options.database.listeners.delete(this.listener)
    this.options.machines.off('destroying', this.destroying)
    this.options.machines.off('held', this.held)
    for (const live of [...this.live]) this.end(live)
  }
}

/**
 * Two connected streams that deliver each write on a later turn, as a
 * socket does: ssh2 answers a key exchange message in the turn it reads
 * it, which a same-turn pair would deliver into the middle of the other
 * side's own send.
 */
export function streamPair(): [Duplex, Duplex] {
  const sides: Duplex[] = []
  const side = (other: () => Duplex): Duplex =>
    new Duplex({
      read(): void {},
      write(chunk: Buffer, _encoding, done): void {
        setImmediate(() => {
          other().push(chunk)
          done()
        })
      },
      final(done): void {
        setImmediate(() => {
          other().push(null)
          done()
        })
      },
      destroy(error, done): void {
        setImmediate(() => other().destroy())
        done(error)
      },
    })
  sides.push(
    side(() => sides[1]!),
    side(() => sides[0]!),
  )
  return [sides[0]!, sides[1]!]
}

/** The onward pty request for a client's terminal. */
function ttyOptions(tty: PseudoTtyInfo): {
  rows: number
  cols: number
  height: number
  width: number
  term: string
  modes?: PseudoTtyInfo['modes']
} {
  return {
    rows: tty.rows,
    cols: tty.cols,
    height: tty.height,
    width: tty.width,
    term: tty.term,
    ...(tty.modes == null ? {} : { modes: tty.modes }),
  }
}
