import { connect } from 'node:net'
import type { Duplex } from 'node:stream'
import {
  bridgeDuplexes,
  streamDuplex,
  type Link,
  type MethodTable,
  type Stream,
} from '../link/link.js'
import { streamPair } from './relay/relay.js'
import { IN_PROCESS, type NodeRecord } from './nodes.js'
import { relayed, testMachineOf } from './mesh.js'
import { asMeshRelayParams, type MeshLinkKind } from '../shared/api/mesh.js'

/**
 * How long the master waits for a direct peer's mesh listener, or its own
 * engine's, to accept: the engine's own DialTimeout (10 s), so a peer whose
 * connects are dropped is refused before the engine dials again.
 */
export const MESH_CONNECT_MS = 10_000

/** A refused `mesh.relay`: the reason is the stream's abort and the master's log line. */
export class MeshRelayRefusal extends Error {}

/** What the master's mesh relay needs of the master. */
export interface MeshRelayOptions {
  /** The paired nodes. */
  nodes: () => NodeRecord[]
  /** The master's mesh name; undefined before the mesh has a CA. */
  masterName: () => string | undefined
  /** A `direct-tcpip` stream to a port on a test machine, through its onward connection. */
  forward: (machineId: string, port: number) => Promise<Duplex>
  /** Test machines' `destroying` and `held` events: their open streams close. */
  machines: {
    on(event: 'destroying' | 'held', listener: (id: string) => void): unknown
  }
  /** VM-host pool machines, paired at `vm:<name>`. */
  vms: {
    /** A stream to a port of the machine, through its VM host's link (`Pools.tunnel`). */
    tunnel: (host: string, port: number) => Promise<Duplex>
    /** The fingerprint of the VM host the machine runs on, if the master knows it. */
    hostOf: (host: string) => string | undefined
  }
  /**
   * The paired nodes' `removed` (a pool machine's retire removes its node)
   * and `disconnected` (a VM host's link dropped) events: the open streams
   * into that machine, or through that VM host, close.
   */
  registry: {
    on(
      event: 'removed' | 'disconnected',
      listener: (fingerprint: string) => void,
    ): unknown
  }
  /** Where the master's own engine listens for the mesh: its port, and its host (loopback by default). */
  meshPort?: number
  meshHost?: string
  /** How long a far end (a TCP connect, or a relayed peer's forward) may take to open (default `MESH_CONNECT_MS`). */
  connectMs?: number
  log: (line: string) => void
  now?: () => number
}

/**
 * One open relay stream, closed when its test machine is destroyed or
 * held, or its VM-host pool machine retires or its VM host's link drops.
 */
interface Open extends Ends {
  close: () => void
}

/**
 * The master's end of the cluster mesh's relayed links (strategy §2 "Nodes
 * no peer can reach directly"). A member's engine whose peer is listed
 * `via: relay` dials through its masond, which opens `mesh.relay` on its
 * link to the master (the master's own engine, in process). The master
 * opens the far end, into a relayed peer's test machine through the SSH
 * relay, into a relayed VM-host pool machine through its VM host's link,
 * by TCP to a direct peer's mesh address, or to its own engine, and pipes
 * the bytes, which are the mesh's own TLS: the master never reads them.
 * Each stream writes one log line when it opens and one when it closes; a
 * refusal writes one line too.
 */
export class MeshRelay {
  private readonly open = new Set<Open>()
  constructor(private readonly options: MeshRelayOptions) {
    const close = (id: string): void => {
      for (const open of [...this.open]) if (open.machine === id) open.close()
    }
    options.machines.on('destroying', close)
    options.machines.on('held', close)
    options.registry.on('removed', (fingerprint: string) => {
      for (const open of [...this.open])
        if (open.node === fingerprint) open.close()
    })
    options.registry.on('disconnected', (fingerprint: string) => {
      for (const open of [...this.open])
        if (open.vmHost === fingerprint) open.close()
    })
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /** The `mesh.relay` stream every member's link answers. */
  methods(): MethodTable {
    return {
      streams: {
        'mesh.relay': async (stream, params, link): Promise<void> => {
          await this.serve(stream, params, link)
        },
      },
    }
  }

  private async serve(
    stream: Stream,
    params: unknown,
    link: Link,
  ): Promise<void> {
    // Wrapped before the far end opens: the caller's first bytes (its TLS
    // hello) may arrive meanwhile, and a bare stream would drop them.
    const near = streamDuplex(stream)
    near.on('error', () => undefined)
    let far: Far
    let caller: string
    let peer: string
    let kind: MeshLinkKind
    try {
      const parsed = readParams(params)
      peer = parsed.peer
      kind = parsed.kind
      const fingerprint = link.peer?.fingerprint
      const node = this.options
        .nodes()
        .find((node) => node.fingerprint === fingerprint)
      if (node?.meshName == null || node.host === IN_PROCESS)
        throw new MeshRelayRefusal('the caller is not a mesh member')
      caller = node.meshName
      far = await this.reach(caller, peer)
    } catch (error) {
      const reason = (error as Error)?.message ?? String(error)
      this.options.log(`mesh.relay refused: ${reason}`)
      stream.abort(reason)
      return
    }
    if (near.destroyed) {
      far.socket.destroy()
      return
    }
    this.bridge(near, far, caller, peer, kind)
  }

  /**
   * The same relay for the master's own engine, in process: the duplex
   * its socket's connection is piped to. Rejects with the refusal.
   */
  async openFor(
    caller: string,
    peer: string,
    kind: MeshLinkKind,
  ): Promise<Duplex> {
    let far: Far
    try {
      far = await this.reach(caller, peer)
    } catch (error) {
      this.options.log(
        `mesh.relay refused: ${(error as Error)?.message ?? String(error)}`,
      )
      throw error
    }
    const [near, end] = streamPair()
    this.bridge(end, far, caller, peer, kind)
    return near
  }

  /** Opens the far end for `caller`'s link to `peer`, or refuses. */
  private async reach(caller: string, peer: string): Promise<Far> {
    if (peer === caller)
      throw new MeshRelayRefusal('a node cannot relay to itself')
    const masterName = this.options.masterName()
    if (peer === masterName) {
      const port = this.options.meshPort
      if (port == null) throw new MeshRelayRefusal('the master runs no engine')
      return {
        socket: await this.tcp(this.options.meshHost ?? '127.0.0.1', port),
        ends: {},
      }
    }
    const node = this.options
      .nodes()
      .find((node) => node.meshName === peer && node.host !== IN_PROCESS)
    if (node == null) throw new MeshRelayRefusal(`unknown peer ${peer}`)
    if (node.meshPort == null)
      throw new MeshRelayRefusal(`${peer} has no mesh port`)
    const via = relayed(node)
    if (via != null) {
      const machine = testMachineOf(node)
      try {
        if (machine != null)
          return {
            socket: await bounded(
              this.options.forward(machine, node.meshPort),
              this.options.connectMs ?? MESH_CONNECT_MS,
            ),
            ends: { machine },
          }
        const vmHost = this.options.vms.hostOf(via)
        return {
          socket: await bounded(
            this.options.vms.tunnel(via, node.meshPort),
            this.options.connectMs ?? MESH_CONNECT_MS,
          ),
          ends: {
            node: node.fingerprint,
            ...(vmHost == null ? {} : { vmHost }),
          },
        }
      } catch (error) {
        throw new MeshRelayRefusal(
          `${peer} cannot be reached: ${(error as Error)?.message ?? String(error)}`,
        )
      }
    }
    return { socket: await this.tcp(node.host, node.meshPort), ends: {} }
  }

  /** A TCP far end, bounded by the connect timeout. */
  private async tcp(host: string, port: number): Promise<Duplex> {
    return await tcp(host, port, this.options.connectMs ?? MESH_CONNECT_MS)
  }

  /** Pipes `near` and the far end both ways until both have ended, or either fails, with the open and close lines. */
  private bridge(
    near: Duplex,
    far: Far,
    caller: string,
    peer: string,
    kind: MeshLinkKind,
  ): void {
    const name = `mesh ${kind} link ${caller} → ${peer} through the relay`
    const started = this.now()
    let bytesIn = 0
    let bytesOut = 0
    const open: Open = { ...far.ends, close: () => undefined }
    this.open.add(open)
    this.options.log(`${name} opened`)
    near.on('data', (chunk: Buffer) => {
      bytesIn += chunk.length
    })
    far.socket.on('data', (chunk: Buffer) => {
      bytesOut += chunk.length
    })
    // Closed once both directions have ended, so a side's last bytes reach
    // the other before either is destroyed.
    open.close = bridgeDuplexes(
      near,
      far.socket,
      () => {
        this.open.delete(open)
        const seconds = Math.round((this.now() - started) / 1000)
        this.options.log(
          `${name} closed after ${seconds} s, ${bytesIn} bytes in, ${bytesOut} bytes out`,
        )
      },
      this.options.connectMs ?? MESH_CONNECT_MS,
    )
  }

  /** Closes every open stream (the master stops). */
  stop(): void {
    for (const open of [...this.open]) open.close()
  }
}

/** `mesh.relay`'s params, or a refusal. */
function readParams(params: unknown): { peer: string; kind: MeshLinkKind } {
  try {
    return asMeshRelayParams(params)
  } catch {
    throw new MeshRelayRefusal('unreadable params')
  }
}

/** What a relay stream runs into, for closing it when that goes. */
interface Ends {
  /** The test machine (`machine:<id>`). */
  machine?: string
  /** The VM-host pool machine's node, by fingerprint. */
  node?: string
  /** That machine's VM host, by fingerprint. */
  vmHost?: string
}

/** A relay stream's far end, and what it runs into. */
interface Far {
  socket: Duplex
  ends: Ends
}

/**
 * A far end being opened, refused once it takes longer than `timeoutMs`
 * (a relayed peer's forward waits on its onward connection, which a
 * half-dead one answers only when its keepalive gives up); one that opens
 * after that is closed.
 */
async function bounded(
  opening: Promise<Duplex>,
  timeoutMs: number,
): Promise<Duplex> {
  return await new Promise<Duplex>((resolve, reject) => {
    let late = false
    const timer = setTimeout(() => {
      late = true
      reject(new Error(`no answer after ${timeoutMs} ms`))
    }, timeoutMs)
    opening.then(
      (socket) => {
        clearTimeout(timer)
        if (late) socket.destroy()
        else resolve(socket)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error as Error)
      },
    )
  })
}

/**
 * A TCP connection to `host:port`, once it is connected; refused when the
 * connect fails or takes longer than `timeoutMs`.
 */
async function tcp(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<Duplex> {
  return await new Promise<Duplex>((resolve, reject) => {
    const socket = connect({ host, port })
    let settled = false
    const refuse = (why: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      reject(new MeshRelayRefusal(`${host}:${port} cannot be reached: ${why}`))
    }
    const timer = setTimeout(() => {
      refuse(`no answer after ${timeoutMs} ms`)
    }, timeoutMs)
    socket.once('connect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once('error', (error) => {
      refuse(error.message)
    })
  })
}

/** The master's `mesh.relay` link stream, merged into every member role's method table. */
export const meshRelayMethods = (master: {
  meshRelay: MeshRelay
}): MethodTable => master.meshRelay.methods()

/** `mesh.relay` for the master's own engine, in process (no link). */
export async function meshRelayOpen(
  master: { meshRelay: MeshRelay },
  caller: string,
  peer: string,
  kind: MeshLinkKind,
): Promise<Duplex> {
  return await master.meshRelay.openFor(caller, peer, kind)
}
