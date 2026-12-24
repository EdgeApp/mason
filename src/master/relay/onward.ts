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
  /** Kept open with no user (an outbound reach's link). */
  keep: boolean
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
 * first use and shared by every user of it (the init runner here; the
 * relay's client sessions from M3). Over an inbound reach it closes when
 * its last user is done, or when the machine goes.
 */
export class OnwardConnections {
  private readonly open = new Map<string, Entry>()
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
          keep: target.reach.kind === 'outbound',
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
   * none is open. The connection is released when `body` settles.
   */
  async use<T>(
    target: OnwardTarget,
    body: (client: SshClient) => Promise<T>,
  ): Promise<T> {
    if (this.closed)
      throw new OnwardError('the master is stopping', 'unreachable')
    let entry = this.open.get(target.id)
    if (entry == null) {
      const handle: Handle = {}
      const opened: Entry = {
        pending: this.connect(target, handle),
        users: 0,
        handle,
      }
      entry = opened
      this.open.set(target.id, opened)
      opened.pending.then(
        (shared) => {
          void shared.closed.then(() => {
            if (this.open.get(target.id) === opened) this.open.delete(target.id)
          })
        },
        () => {
          if (this.open.get(target.id) === opened) this.open.delete(target.id)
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
    try {
      return await body(shared.client)
    } finally {
      entry.users--
      if (entry.users === 0 && !shared.keep) {
        if (this.open.get(target.id) === entry) this.open.delete(target.id)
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
    return this.open.has(id)
  }

  /** Ends a machine's connection, for its teardown. */
  close(id: string): void {
    const entry = this.open.get(id)
    if (entry == null) return
    this.open.delete(id)
    end(entry.handle)
  }

  /** Ends every connection and opens no other: the master is stopping. */
  closeAll(): void {
    this.closed = true
    for (const id of [...this.open.keys()]) this.close(id)
    for (const handle of this.lingering) end(handle)
  }
}
