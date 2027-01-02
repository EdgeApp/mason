import type { Graph } from '../pipeline/graph.js'
import type { MasterDatabase } from './database.js'

/**
 * The newest graph recorded for a branch, with its key: one a run with no
 * app ID recorded, else the newest of all, since a setup with `m.app` set
 * may declare other workflows. Each is one index seek.
 */
export function newestGraph(
  master: MasterDatabase,
  project: number,
  branch: string,
): { key: string; graph: Graph } | undefined {
  const row =
    master.db
      .prepare(
        'SELECT key,graph FROM graphs WHERE project_id=? AND branch=? AND app_id IS NULL ORDER BY created DESC LIMIT 1',
      )
      .get(project, branch) ??
    master.db
      .prepare(
        'SELECT key,graph FROM graphs WHERE project_id=? AND branch=? ORDER BY created DESC LIMIT 1',
      )
      .get(project, branch)
  return row == null
    ? undefined
    : {
        key: String(row.key),
        graph: JSON.parse(String(row.graph)) as Graph,
      }
}
