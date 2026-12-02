import { createPublicKey } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { asArray, asObject, asOptional, asString } from 'cleaners'
import type { MethodTable } from '../link/link.js'
import type { MeshUpdate } from '../shared/api/mesh.js'
import { readPrivate, writePrivate } from './dataDir.js'
import type { EngineSupervisor } from './engine.js'
import { meshKey, spkiBase64, verifyMeshLeaf } from './x509.js'

/** What the master sends in `mesh.update`; unknown fields are ignored. */
export const asMeshUpdate = asObject({
  name: asString,
  ca: asString,
  certificate: asString,
  peers: asArray(
    asObject({
      name: asString,
      addr: asOptional(asString, ''),
      version: asOptional(asString, ''),
      via: asOptional(asString, 'direct'),
    }),
  ),
  revoked: asOptional(asArray(asString), []),
})

/** What `mesh.key` answers: the node's public mesh key, its mesh port, and the certificate it holds. */
export interface MeshKeyAnswer {
  /** SPKI DER, base64. */
  publicKey: string
  port: number
  /** The certificate of its last update (PEM), so a restarted master need not issue a new one. */
  certificate?: string
}

/** `<data>/mesh/state.json`: the last update, which holds no private key. */
export const meshStatePath = (dir: string): string =>
  path.join(dir, 'mesh', 'state.json')

/** The mesh name in a node's saved state, which its engine starts under. */
export function savedMeshName(dir: string): string | undefined {
  return readMeshState(dir)?.name
}

function readMeshState(dir: string): MeshUpdate | undefined {
  const file = meshStatePath(dir)
  if (!existsSync(file)) return undefined
  try {
    return asMeshUpdate(JSON.parse(readPrivate(file)))
  } catch {
    return undefined
  }
}

/** The hint `masond status` adds to a refused cluster push. */
export const MESH_PORT_HINT =
  'give each masond node on this computer its own --mesh-port'

/**
 * A node's member of the cluster mesh: its mesh key, the master's last
 * update (`<data>/mesh/state.json`), and the push of both to its engine
 * (`PUT /v1/hub/cluster` on the admin socket) on each update and after
 * every READY. A worker and a host answer the master's `mesh.key` and
 * `mesh.update` over their link; the master runs one in process.
 */
export class MeshMember {
  private state: MeshUpdate | undefined
  /** Why the engine refused the last push; cleared by one it accepts. */
  private refused: string | undefined
  private logged: string | undefined
  private pushing: Promise<void> = Promise.resolve()
  /** The body of the last push the engine accepted; an engine starts with no cluster. */
  private accepted: string | undefined = '{}'
  constructor(
    private readonly options: {
      dir: string
      /** The node's engine, when it runs one. */
      engine: () => EngineSupervisor | undefined
      /** The engine's mesh port, which the master records. */
      port: number
      log: (line: string) => void
    },
  ) {
    this.state = readMeshState(options.dir)
  }

  /** The link methods a worker or a host answers its master with. */
  methods(): MethodTable {
    return {
      requests: { 'mesh.key': (): MeshKeyAnswer => this.key() },
      events: {
        'mesh.update': (params): void => {
          this.apply(params)
        },
      },
      streams: {},
    }
  }

  /** The public half of the node's mesh key, made the first time. */
  key(): MeshKeyAnswer {
    return {
      publicKey: spkiBase64(meshKey(this.options.dir)),
      port: this.options.port,
      ...(this.state == null ? {} : { certificate: this.state.certificate }),
    }
  }

  /** The last update, as saved. */
  saved(): MeshUpdate | undefined {
    return this.state
  }

  /** Why the engine is not in the mesh: the reason it refused the last push. */
  status(): string | undefined {
    return this.refused
  }

  /**
   * Applies an update: the certificate must chain to the CA, hold this
   * node's key and name the update's name. It is then saved and pushed to
   * the engine, restarted first under a new name. One that fails a check
   * is refused, logged and not saved.
   */
  apply(params: unknown): void {
    let update: MeshUpdate
    try {
      update = asMeshUpdate(params)
      const why = verifyMeshLeaf(
        update.ca,
        update.certificate,
        update.name,
        createPublicKey(meshKey(this.options.dir)),
      )
      if (why != null) throw new Error(why)
    } catch (error) {
      this.options.log(
        `mesh: refused an update: ${(error as Error)?.message ?? String(error)}`,
      )
      return
    }
    const same = JSON.stringify(update) === JSON.stringify(this.state)
    this.state = update
    if (!same)
      writePrivate(
        meshStatePath(this.options.dir),
        JSON.stringify(update) + '\n',
      )
    const engine = this.options.engine()
    if (engine != null && engine.name !== update.name) {
      // The engine is pushed its cluster at its next READY.
      engine.restartAs(update.name)
      return
    }
    void this.push()
  }

  /** The engine said READY: it gets the saved cluster, if any. */
  ready(): void {
    this.accepted = '{}'
    void this.push()
  }

  /** The node was removed: its mesh key and state go, and the engine leaves the mesh. */
  clear(): void {
    this.state = undefined
    rmSync(path.join(this.options.dir, 'mesh'), {
      recursive: true,
      force: true,
    })
    void this.push()
  }

  /** Pushes the saved state (or `{}` without one) to the engine, one push at a time. */
  async push(): Promise<void> {
    this.pushing = this.pushing.then(async () => {
      await this.pushNow()
    })
    await this.pushing
  }

  private async pushNow(): Promise<void> {
    const engine = this.options.engine()
    if (engine == null || engine.status().state !== 'running') return
    const state = this.state
    if (state != null && state.name !== engine.name) return
    const body =
      state == null
        ? {}
        : {
            ...state,
            key: meshKey(this.options.dir)
              .export({ type: 'pkcs8', format: 'pem' })
              .toString(),
          }
    const text = JSON.stringify(body)
    if (text === this.accepted) return
    let reason: string | undefined
    try {
      const answer = await engine.admin('PUT', '/v1/hub/cluster', { body })
      if (answer.status === 200) {
        this.accepted = text
        this.refused = undefined
        this.logged = undefined
        return
      }
      reason = refusal(answer.status, answer.body)
    } catch (error) {
      reason = (error as Error)?.message ?? String(error)
    }
    this.accepted = undefined
    this.refused = reason
    if (this.logged !== reason) {
      this.logged = reason
      this.options.log(`mesh: the engine refused the cluster: ${reason}`)
    }
  }
}

/** The message of an engine's error answer, else its status. */
function refusal(status: number, body: string): string {
  try {
    const message = (JSON.parse(body) as { error?: { message?: unknown } })
      .error?.message
    if (typeof message === 'string' && message !== '') return message
  } catch {
    // Not JSON.
  }
  return `status ${status}`
}
