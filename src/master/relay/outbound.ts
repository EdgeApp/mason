import { createHash, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Duplex } from 'node:stream'
import { createWebSocketStream } from 'ws'
import type { MachineRow, TestMachines } from '../machines/machines.js'
import { OnwardError } from './onward.js'
import { isVncPath } from '../cloud/vnc.js'
import {
  isSshPath,
  refuseUpgrade,
  sshSockets,
  type UpgradeListener,
} from './websocket.js'

/** The outbound reach's path: `/api/v2/test-machines/<machine id>/reach`. */
export const REACH_PATH = /^\/api\/v2\/test-machines\/([^/]+)\/reach$/

/** Whether an upgrade path is the outbound reach's. */
export const isReachPath = (pathname: string): boolean =>
  REACH_PATH.test(pathname)

/**
 * The upgrade paths `/live` leaves to their own handlers: on the master the
 * SSH path, the outbound reach and screen sharing, on a host the SSH path
 * only (a host has neither of the others, so their paths are refused with
 * 404 like any other).
 */
export const liveOthers = (master: boolean): ((pathname: string) => boolean) =>
  master
    ? (pathname): boolean =>
        isSshPath(pathname) || isReachPath(pathname) || isVncPath(pathname)
    : isSshPath

/** The sentence a client meets while a machine's agent is away. */
export const notConnected = (id: string): string =>
  `machine ${id} is not connected`

/** One agent's link: its stream, and whether an onward connection holds it. */
interface ReachLink {
  stream: Duplex
  taken: boolean
}

/**
 * The outbound reaches: for each machine that cannot be dialled, the one
 * stream its agent opened to the master. The onward connection takes the
 * stream once and runs over it while the link is up. A second link from
 * the same machine replaces the first, whose stream (and so every session
 * over it) ends. Emits `connected` and `disconnected` with the machine id.
 */
export class OutboundReaches extends EventEmitter {
  private readonly links = new Map<string, ReachLink>()

  /** Takes an agent's stream, replacing the machine's earlier one. */
  register(id: string, stream: Duplex): void {
    const link: ReachLink = { stream, taken: false }
    const earlier = this.links.get(id)
    this.links.set(id, link)
    stream.on('error', () => undefined)
    stream.once('close', () => {
      if (this.links.get(id) !== link) return
      this.links.delete(id)
      this.emit('disconnected', id)
    })
    earlier?.stream.destroy()
    this.emit('connected', id)
  }

  /** Whether a machine's agent has a link up. */
  connected(id: string): boolean {
    return this.links.has(id)
  }

  /**
   * The machine's link for one onward connection. Refused when no agent is
   * connected, or when an onward connection already holds the link.
   */
  take(id: string): Duplex {
    const link = this.links.get(id)
    if (link == null || link.taken)
      throw new OnwardError(notConnected(id), 'unreachable')
    link.taken = true
    return link.stream
  }

  /** Why a machine cannot be reached now: an outbound machine whose agent is away. */
  away(row: Pick<MachineRow, 'id' | 'reach'> | undefined): string | undefined {
    return row?.reach === 'outbound' && !this.connected(row.id)
      ? notConnected(row.id)
      : undefined
  }

  /**
   * Ties the links to the test machines: a connecting agent wakes its
   * machine, a lost one marks it, and a machine's teardown ends its link.
   */
  attach(
    machines: Pick<TestMachines, 'outboundConnected' | 'outboundLost' | 'on'>,
  ): void {
    this.on('connected', (id: string) => machines.outboundConnected(id))
    this.on('disconnected', (id: string) => machines.outboundLost(id))
    machines.on('destroying', (id: string) => this.drop(id))
  }

  /** Ends a machine's link, for its teardown. */
  drop(id: string): void {
    this.links.get(id)?.stream.destroy()
  }

  /** Ends every link. */
  close(): void {
    for (const link of [...this.links.values()]) link.stream.destroy()
  }
}

const sha256 = (text: string): Buffer =>
  createHash('sha256').update(text).digest()

/** The token of an `Authorization: Bearer` header. */
const bearer = (header: string | undefined): string | undefined =>
  header == null ? undefined : /^Bearer (\S+)$/.exec(header)?.[1]

/** Whether a token is the one whose SHA-256 the row keeps, compared in fixed time. */
function tokenMatches(row: MachineRow | undefined, token: string): boolean {
  if (row?.reach !== 'outbound' || row.reach_token_hash == null) return false
  const want = Buffer.from(row.reach_token_hash, 'hex')
  const got = sha256(token)
  return want.length === got.length && timingSafeEqual(want, got)
}

export interface ReachWebSocketOptions {
  machines: { row(id: string): MachineRow | undefined }
  reaches: Pick<OutboundReaches, 'register'>
  pingMs?: number
}

/**
 * The master's `/api/v2/test-machines/:id/reach` upgrade: a machine's
 * agent, with the reach token the bootstrap gave it, opens the stream the
 * onward connection reaches the machine's sshd over. A missing or wrong
 * token, an unknown id and an inbound machine are all 401; a machine that
 * is no longer live is 410. Binary frames only, pinged as the SSH
 * WebSocket is. Other paths are left to the server's other handlers.
 */
export function serveReach(
  server: {
    on(event: 'upgrade', listener: UpgradeListener): unknown
    off(event: 'upgrade', listener: UpgradeListener): unknown
  },
  options: ReachWebSocketOptions,
): { close(): void } {
  const sockets = sshSockets(options.pingMs)
  const upgrade: UpgradeListener = (req, socket, head) => {
    const pathname = new URL(req.url ?? '/', 'http://node').pathname
    const match = REACH_PATH.exec(pathname)
    if (match == null) return
    let id: string
    try {
      id = decodeURIComponent(match[1]!)
    } catch {
      refuseUpgrade(socket, 404, 'Not found')
      return
    }
    const token = bearer(req.headers.authorization)
    const row = options.machines.row(id)
    if (token == null || !tokenMatches(row, token)) {
      refuseUpgrade(socket, 401, `The reach token is not valid for ${id}`)
      return
    }
    if (
      row!.state === 'destroying' ||
      row!.state === 'destroyed' ||
      row!.destroyed_at != null
    ) {
      refuseUpgrade(socket, 410, `Test machine ${id} is destroyed`)
      return
    }
    sockets.upgrade(req, socket, head, (ws) => {
      const stream = createWebSocketStream(ws)
      // The stream closes with the socket, so the onward connection over it does.
      ws.once('close', () => stream.destroy())
      options.reaches.register(id, stream)
    })
  }
  server.on('upgrade', upgrade)
  return {
    close: (): void => {
      server.off('upgrade', upgrade)
      sockets.close()
    },
  }
}
