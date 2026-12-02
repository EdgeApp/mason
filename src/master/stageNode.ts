import type { DatabaseSync } from 'node:sqlite'
import { providerLabel } from './cloud/pools.js'

/** A stage's node as runs show it. */
export interface StageNode {
  /** The node's own name, or `<pool> #<id>` for a pool machine known only by its row. */
  name: string
  /** As a run page shows it: a cloud machine's name carries its provider (`NoMac: <session>`). */
  label: string
  /** The node is no longer in the registry. */
  gone?: true
}

export interface StageNodeSources {
  db: DatabaseSync
  /** A node in the registry: its name and its label (`Master.nodeLabel`). */
  live: (fingerprint: string) => { name: string; label: string } | undefined
  /** A pool machine's provider by its key, a destroyed machine's too. */
  machineProvider: (fingerprint: string) => string | undefined
}

/**
 * Names the node a stage ran on: the live node; else, marked gone, the name
 * stored at assignment, the removed `nodes` row's, a pool machine's
 * `<pool> #<id>`, or a cloud host's. A key nothing matches has no name.
 */
export function stageNode(
  sources: StageNodeSources,
  fingerprint: string,
  stored: string | null | undefined,
): StageNode | undefined {
  const live = sources.live(fingerprint)
  if (live != null) return { name: live.name, label: live.label }
  const { db } = sources
  const node = db
    .prepare('SELECT name,host FROM nodes WHERE fingerprint=?')
    .get(fingerprint) as { name: string; host: string } | undefined
  const machine = db
    .prepare(
      'SELECT id,pool FROM cloud_machines WHERE fingerprint=? ORDER BY id DESC LIMIT 1',
    )
    .get(fingerprint) as { id: number; pool: string } | undefined
  const host = db
    .prepare(
      'SELECT name,provider FROM cloud_hosts WHERE fingerprint=? ORDER BY created_at DESC LIMIT 1',
    )
    .get(fingerprint) as { name: string; provider: string } | undefined
  const provider =
    node?.host.startsWith('nomac:') === true
      ? 'nomac'
      : machine != null
        ? sources.machineProvider(fingerprint)
        : host?.provider
  const name = stored ?? node?.name
  if (name != null)
    return { name, label: providerLabel(name, provider), gone: true }
  if (machine != null) {
    const id = `${machine.pool} #${machine.id}`
    return { name: id, label: id, gone: true }
  }
  if (host != null)
    return {
      name: host.name,
      label: providerLabel(host.name, provider),
      gone: true,
    }
  return undefined
}
