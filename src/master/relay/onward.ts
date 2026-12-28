import { connect } from 'node:net'
import type { Duplex } from 'node:stream'
import ssh2, { type Client as SshClient } from 'ssh2'

const { Client, utils } = ssh2

/**
 * How the master reaches a machine's sshd: `inbound` dials its address;
 * `outbound` takes the stream the machine's agent opened to the master;
 * `tunnel` opens a stream to it through its VM host's link.
 */
export type MachineReach =
  | { kind: 'inbound'; host: string; port: number }
  | { kind: 'outbound'; stream: () => Promise<Duplex> }
  | { kind: 'tunnel'; stream: () => Promise<Duplex> }

/**
 * An ed25519 key pair in OpenSSH form. ssh2's `generateKeyPairSync` drops
 * the leading zero byte of a public key that starts with one (about one
 * pair in two hundred), writing a pair neither ssh2 nor OpenSSH reads
 * back; such a pair is made again.
 */
export function sshKeyPair(comment?: string): {
  private: string
  public: string
} {
  for (;;) {
    const pair =
      comment == null
        ? utils.generateKeyPairSync('ed25519')
        : utils.generateKeyPairSync('ed25519', { comment })
    if (
      !(utils.parseKey(pair.public) instanceof Error) &&
      !(utils.parseKey(pair.private) instanceof Error)
    )
      return pair
  }
}

/** One machine as the onward connection reaches it. */
export interface OnwardTarget {
  id: string
  reach: MachineReach
  /** The pinned host key, an OpenSSH public line. */
  hostKey: string
  /** The master's per-machine key, OpenSSH private form; it logs in as root. */
  machineKey: string
}

/** Why an onward connection did not authenticate. */
export class OnwardError extends Error {
  constructor(
    message: string,
    /** `host-key`: the machine showed another host key; `auth`: root refused the key; `unreachable`: anything else. */
    readonly kind: 'host-key' | 'auth' | 'unreachable',
  ) {
    super(message)
  }
}

interface Shared {
  client: SshClient
  /** An outbound reach's link: kept open with no user. */
  link: boolean
  /** Its last user that said so asked to keep it open. */
  kept: boolean
  closed: Promise<void>
}

/**
 * A machine's connection, open or opening, and its users. A user is
 * counted as it takes the entry, before the connection is ready, so the
 * last one to finish never ends a connection another has just taken.
 */
interface Entry {
  pending: Promise<Shared>
  users: number
  handle: Handle
}

/** What ends a connection, also before it is ready. */
interface Handle {
  /** The client's socket or stream, from the start of the handshake. */
  sock?: Duplex
  /** One ended while its stream still opens never connects. */
  ended?: true
}

/**
 * Ends a connection at once. ssh2's `end()` waits for the machine to close
 * its side, which a deleted one never does, and the socket would keep the
 * master running; its `destroy()` does nothing once either side has ended.
 * So the socket itself is destroyed.
 */
function end(handle: Handle): void {
  handle.ended = true
  handle.sock?.destroy()
}

export interface OnwardOptions {
  /** How long a handshake may take. */
  readyTimeoutMs?: number
  /**
   * How often a connection is checked with a keepalive; three missed in a
   * row end it, so a machine that drops off silently ends its sessions.
   */
  keepaliveMs?: number
  /**
   * How long a connection its last user is done with may take to send what
   * is still queued and be closed by the machine: 30 s.
   */
  lingerMs?: number
}

/**
 * The master's onward SSH connections: at most one per machine, opened on
 * first use and shared by every user of it at that time (the init runner
 * here; the relay's client sessions from M3), and one more for the users
 * that keep theirs open between visits (the monitor), which no session gets:
 * a login's environment and limits are those of when it was made. Over an
 * inbound reach the first closes when its last user is done; both close when
 * the machine goes. An outbound machine has one link, so everyone shares the
 * connection over it.
 */
export class OnwardConnections {
  /** The shared connections, by machine. */
  private readonly open = new Map<string, Entry>()
  /** Those kept open between visits, by machine. */
  private readonly visits = new Map<string, Entry>()
  /** Connections with no user left, sending what is still queued. */
  private readonly lingering = new Set<Handle>()
  private closed = false
  constructor(private readonly options: OnwardOptions = {}) {}

  /** Connects as root, checking the host key against the pin. */
  private async connect(target: OnwardTarget, handle: Handle): Promise<Shared> {
    const pinned = utils.parseKey(target.hostKey)
    if (pinned instanceof Error)
      throw new Error(`The pinned host key of ${target.id} does not parse`)
    const want = pinned.getPublicSSH()
    let mismatch = false
    const stream =
      target.reach.kind === 'inbound' ? undefined : await target.reach.stream()
    if (handle.ended === true) {
      stream?.destroy()
      throw new OnwardError('the connection was closed', 'unreachable')
    }
    const client = new Client()
    const sock =
      target.reach.kind === 'inbound'
        ? connect({ host: target.reach.host, port: target.reach.port })
        : stream!
    handle.sock = sock
    return await new Promise<Shared>((resolve, reject) => {
      let ready = false
      // An outbound link is spent with its connection: the agent redials.
      const closed = new Promise<void>((done) =>
        client.once('close', () => {
          sock.destroy()
          done()
          // Ended in its handshake; nothing to reject once it is ready.
          reject(new OnwardError('the connection was closed', 'unreachable'))
        }),
      )
      client.once('ready', () => {
        ready = true
        resolve({
          client,
          link: target.reach.kind === 'outbound',
          kept: false,
          closed,
        })
      })
      // Every error ends the connection; later ones are heard, never thrown.
      client.on('error', (error: Error & { level?: string }) => {
        end(handle)
        if (ready) return
        reject(
          mismatch
            ? new OnwardError(
                'the host key never matched the pinned key',
                'host-key',
              )
            : error.level === 'client-authentication'
              ? new OnwardError('the machine refused the master’s key', 'auth')
              : new OnwardError(error.message, 'unreachable'),
        )
      })
      // A key ssh2 refuses throws before it listens to the socket.
      sock.on('error', () => undefined)
      try {
        client.connect({
          sock,
          username: 'root',
          privateKey: target.machineKey,
          readyTimeout: this.options.readyTimeoutMs ?? 20_000,
          keepaliveInterval: this.options.keepaliveMs ?? 30_000,
          keepaliveCountMax: 3,
          hostVerifier: (key: Buffer): boolean => {
            mismatch = !key.equals(want)
            return !mismatch
          },
        })
      } catch (error) {
        sock.destroy()
        throw error
      }
    })
  }

  /**
   * Runs `body` on the machine's shared connection, opening it first when
   * none is open. The connection is released when `body` settles. A user
   * that comes again and again gives `keep`, and has a connection apart from
   * the shared one: `keep` says of what `body` answered whether to leave it
   * open for the next time, since each login costs the machine its login
   * scripts; after one that throws it is not.
   */
  async use<T>(
    target: OnwardTarget,
    body: (client: SshClient) => Promise<T>,
    keep?: (answer: T) => boolean,
  ): Promise<T> {
    if (this.closed)
      throw new OnwardError('the master is stopping', 'unreachable')
    const open =
      keep != null && target.reach.kind !== 'outbound' ? this.visits : this.open
    let entry = open.get(target.id)
    if (entry == null) {
      const handle: Handle = {}
      const opened: Entry = {
        pending: this.connect(target, handle),
        users: 0,
        handle,
      }
      entry = opened
      open.set(target.id, opened)
      opened.pending.then(
        (shared) => {
          void shared.closed.then(() => {
            if (open.get(target.id) === opened) open.delete(target.id)
          })
        },
        () => {
          if (open.get(target.id) === opened) open.delete(target.id)
        },
      )
    }
    entry.users++
    let shared: Shared
    try {
      shared = await entry.pending
    } catch (error) {
      entry.users--
      throw error
    }
    let kept = false
    try {
      const answer = await body(shared.client)
      kept = keep?.(answer) === true
      return answer
    } finally {
      if (keep != null) shared.kept = kept
      entry.users--
      if (entry.users === 0 && !shared.link && !shared.kept) {
        if (open.get(target.id) === entry) open.delete(target.id)
        this.release(shared.client, entry.handle)
      }
    }
  }

  /**
   * Ends a connection its last user is done with, once what is queued for
   * the machine has gone: an upload may still be on its way. One the machine
   * does not close in time is ended all the same.
   */
  private release(client: SshClient, handle: Handle): void {
    const { sock } = handle
    if (this.closed || sock == null || sock.destroyed) {
      end(handle)
      return
    }
    this.lingering.add(handle)
    const timer = setTimeout(() => end(handle), this.options.lingerMs ?? 30_000)
    sock.once('close', () => {
      clearTimeout(timer)
      this.lingering.delete(handle)
    })
    client.end()
  }

  /** Whether a machine has an open (or opening) connection. */
  has(id: string): boolean {
    return this.open.has(id) || this.visits.has(id)
  }

  /** Ends a machine's connections, for its teardown. */
  close(id: string): void {
    for (const open of [this.open, this.visits]) {
      const entry = open.get(id)
      if (entry == null) continue
      open.delete(id)
      end(entry.handle)
    }
  }

  /** Ends every connection and opens no other: the master is stopping. */
  closeAll(): void {
    this.closed = true
    for (const id of [...this.open.keys(), ...this.visits.keys()])
      this.close(id)
    for (const handle of this.lingering) end(handle)
  }
}
