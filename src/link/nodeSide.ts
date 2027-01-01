import { createPublicKey } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import type { Server } from 'node:https'
import path from 'node:path'
import { asArray, asObject, asString } from 'cleaners'
import type { WebSocketServer } from 'ws'
import { readPrivate, writePrivate } from '../node/dataDir.js'
import {
  pairedByFile,
  pairingKey,
  pairingSecret,
  spendPairingKey,
  type Identity,
} from '../node/identity.js'
import { checkMac, handshake, HandshakeRefused } from './handshake.js'
import { CLOSE, Link, type MethodTable } from './link.js'
import { acceptWires } from './network.js'

const asMasterFile = asObject({ fingerprint: asString, publicKey: asString })
const asAssigned = asObject({
  name: asString,
  type: asString,
  labels: asArray(asString),
})
export type Assignment = ReturnType<typeof asAssigned>

/** A worker's or host's pairing with its master, kept in its data directory. */
export class Pairing {
  constructor(
    readonly dir: string,
    readonly identity: Identity,
  ) {}
  private file(name: string): string {
    return path.join(this.dir, name)
  }
  master(): { fingerprint: string; publicKey: string } | undefined {
    return existsSync(this.file('master.json'))
      ? asMasterFile(JSON.parse(readPrivate(this.file('master.json'))))
      : undefined
  }
  /** Set when the master removed this node; pairing again needs --new-key. */
  removed(): boolean {
    return existsSync(this.file('removed'))
  }
  /** The pairing key to print, or undefined when paired or removed. */
  /** The pairing key to print; none for a machine paired by its master's pairing file. */
  key(): string | undefined {
    return this.master() != null ||
      this.removed() ||
      pairedByFile(this.identity)
      ? undefined
      : pairingKey(this.identity)
  }
  /** The secret a master must prove, until the node is paired. */
  secret(): string | undefined {
    return this.master() != null || this.removed()
      ? undefined
      : pairingSecret(this.identity)
  }
  assignment(): Assignment | undefined {
    return existsSync(this.file('assigned.json'))
      ? asAssigned(JSON.parse(readPrivate(this.file('assigned.json'))))
      : undefined
  }
  pair(fingerprint: string, publicKey: string): void {
    writePrivate(
      this.file('master.json'),
      JSON.stringify({ fingerprint, publicKey }) + '\n',
    )
    spendPairingKey(this.identity)
  }
  assign(value: unknown): Assignment {
    const assigned = asAssigned(value)
    writePrivate(this.file('assigned.json'), JSON.stringify(assigned) + '\n')
    return assigned
  }
  forget(): void {
    rmSync(this.file('master.json'), { force: true })
    rmSync(this.file('assigned.json'), { force: true })
    writePrivate(
      this.file('removed'),
      'Removed by its master; start with --new-key to pair again.\n',
    )
  }
  /** --new-key: a new identity may pair again. */
  reset(): void {
    rmSync(this.file('master.json'), { force: true })
    rmSync(this.file('assigned.json'), { force: true })
    rmSync(this.file('removed'), { force: true })
  }
}

export interface NodeLinkOptions {
  pairing: Pairing
  role: 'worker' | 'host'
  /** Methods this node accepts from its master. */
  methods: MethodTable
  heartbeatMs?: number
  handshakeTimeoutMs?: number
  onLink?(link: Link): void
  /** The master configured this node over a link, which it does once it has registered the link. */
  onConfigured?(link: Link): void
  onPaired?(fingerprint: string): void
  onRemoved?(): void
  /** The master asks this node to update to a version; absent, it refuses. */
  onUpdate?(version: unknown): unknown
  /** Where link closes and refused handshakes are logged. */
  log?: (line: string) => void
}

export interface NodeLinks {
  current(): Link | undefined
  /** Closes the link as a shutdown, and settles once the master has its close (1 s at most). */
  close(): Promise<void>
  wss: WebSocketServer
}

/** How long a stopping node waits for its links' close handshakes. */
const CLOSE_HANDSHAKE_MS = 1000

/**
 * Serves the master's links on a node's link listener. An unpaired node
 * accepts one master that proves the pairing secret; a paired node accepts
 * only that master. A newer link replaces the current one.
 */
export function serveNodeLinks(
  server: Server,
  options: NodeLinkOptions,
): NodeLinks {
  const { pairing } = options
  let current: Link | undefined
  const wss = acceptWires(server, (wire, exporter) => {
    if (pairing.removed()) {
      wire.close(CLOSE.refused)
      return
    }
    const paired = pairing.master()
    let proof: string | undefined
    void handshake(wire, {
      identity: pairing.identity,
      role: options.role,
      exporter,
      dialer: false,
      timeoutMs: options.handshakeTimeoutMs ?? 10000,
      acceptHello(hello, publicKey) {
        if (hello.role !== 'master')
          throw new HandshakeRefused('Only a master may link')
        if (paired != null) {
          if (
            hello.fingerprint !== paired.fingerprint ||
            !createPublicKey({
              key: Buffer.from(paired.publicKey, 'base64'),
              format: 'der',
              type: 'spki',
            })
              .export({ type: 'spki', format: 'der' })
              .equals(publicKey.export({ type: 'spki', format: 'der' }))
          )
            throw new HandshakeRefused('Not this node’s master')
          return
        }
        const secret = pairing.secret()
        if (secret == null) throw new HandshakeRefused('Not pairable')
        proof = secret
      },
      checkPairing(mac, masterTranscript) {
        if (paired != null) return
        if (proof == null || !checkMac(proof, mac, masterTranscript))
          throw new HandshakeRefused('Pairing refused')
      },
    }).then(
      (peer) => {
        if (paired == null) {
          // Two pairings racing on one key: only the first one stands.
          if (pairing.master() != null) {
            wire.close(CLOSE.refused)
            return
          }
          pairing.pair(
            peer.fingerprint,
            peer.publicKey
              .export({ type: 'spki', format: 'der' })
              .toString('base64'),
          )
          options.onPaired?.(peer.fingerprint)
        }
        const link = new Link(wire, {
          localRole: options.role,
          peerRole: 'master',
          dialer: false,
          heartbeatMs: options.heartbeatMs ?? 15000,
          peer: {
            fingerprint: peer.fingerprint,
            version: peer.version,
            hostname: peer.hostname,
          },
          methods: {
            ...options.methods,
            requests: {
              ...options.methods.requests,
              'node.configure': (params, link): Assignment => {
                const assigned = pairing.assign(params)
                options.onConfigured?.(link)
                return assigned
              },
              'node.update': (params): unknown => {
                if (options.onUpdate == null)
                  throw new Error('This node does not update over the link')
                return options.onUpdate(
                  (params as { version?: unknown } | undefined)?.version,
                )
              },
            },
            events: {
              ...options.methods.events,
              'node.removed': (_params, link): void => {
                pairing.forget()
                link.close(CLOSE.removed)
                options.onRemoved?.()
              },
            },
          },
        })
        const previous = current
        current = link
        previous?.close(CLOSE.replaced)
        link.on('close', () => {
          options.log?.(
            `Link to the master closed: ${link.closeReason ?? 'unknown'}`,
          )
          if (current === link) current = undefined
        })
        options.onLink?.(link)
      },
      (error: unknown) => {
        options.log?.(
          `Refused a link in the handshake: ${(error as Error).message}`,
        )
        wire.close(CLOSE.refused)
      },
    )
  })
  return {
    current: () => current,
    close: async (): Promise<void> => {
      current?.close(CLOSE.normal)
      wss.close()
      // The listener's closer destroys every socket next: a close frame still
      // in its write queue would never reach the master, which would log the
      // shutdown as a lost connection. The master's answering close says ours
      // arrived.
      await Promise.all(
        [...wss.clients]
          .filter((ws) => ws.readyState === ws.CLOSING)
          .map(
            async (ws) =>
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, CLOSE_HANDSHAKE_MS)
                timer.unref()
                ws.once('close', () => {
                  clearTimeout(timer)
                  resolve()
                })
              }),
          ),
      )
    },
    wss,
  }
}
