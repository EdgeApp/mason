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
}

export interface OnwardOptions {
  /** How long a handshake may take. */
  readyTimeoutMs?: number
  /**
   * How often a connection is checked with a keepalive; three missed in a
   * row end it, so a machine that drops off silently ends its sessions.
   */
  keepaliveMs?: number
}

/**
 * The master's onward SSH connections: at most one per machine, opened on
 * first use and shared by every user of it (the init runner here; the
 * relay's client sessions from M3). Over an inbound reach it closes when
 * its last user is done, or when the machine goes.
 */
export class OnwardConnections {
  private readonly open = new Map<string, Entry>()
  constructor(private readonly options: OnwardOptions = {}) {}

  /** Connects as root, checking the host key against the pin. */
  private async connect(target: OnwardTarget): Promise<Shared> {
    const pinned = utils.parseKey(target.hostKey)
    if (pinned instanceof Error)
      throw new Error(`The pinned host key of ${target.id} does not parse`)
    const want = pinned.getPublicSSH()
    const client = new Client()
    let mismatch = false
    const sock =
      target.reach.kind === 'inbound' ? undefined : await target.reach.stream()
    return await new Promise<Shared>((resolve, reject) => {
      let ready = false
      // An outbound link is spent with its connection: the agent redials.
      const closed = new Promise<void>((done) =>
        client.once('close', () => {
          sock?.destroy()
          done()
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
      client.once('error', (error: Error & { level?: string }) => {
        if (ready) return
        client.end()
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
      client.on('error', () => undefined)
      client.connect({
        ...(target.reach.kind === 'inbound'
          ? { host: target.reach.host, port: target.reach.port }
          : { sock: sock! }),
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
    let entry = this.open.get(target.id)
    if (entry == null) {
      const opened: Entry = { pending: this.connect(target), users: 0 }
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
        shared.client.end()
      }
    }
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
    void entry.pending.then(
      (shared) => shared.client.end(),
      () => undefined,
    )
  }

  /** Ends every connection. */
  closeAll(): void {
    for (const id of [...this.open.keys()]) this.close(id)
  }
}
