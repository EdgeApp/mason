import type { Graph } from '../pipeline/graph.js'
import type { MasterDatabase } from './database.js'

/**
 * The newest graph recorded for a branch, as its `graphs` row: one a run
 * with no app ID recorded, else the newest of all, since a setup with
 * `m.app` set may declare other workflows. Each is one index seek.
 */
export function newestGraph(
  master: MasterDatabase,
  project: number,
  branch: string,
): Graph | undefined {
  const row =
    master.db
      .prepare(
        'SELECT graph FROM graphs WHERE project_id=? AND branch=? AND app_id IS NULL ORDER BY created DESC LIMIT 1',
      )
      .get(project, branch) ??
    master.db
      .prepare(
        'SELECT graph FROM graphs WHERE project_id=? AND branch=? ORDER BY created DESC LIMIT 1',
      )
      .get(project, branch)
  return row == null ? undefined : (JSON.parse(String(row.graph)) as Graph)
}

/** SQL for the key of the graph that {@link newestGraph} answers, for the branch of a row of `graphs` named `row`. */
export const newestGraphKey = (row: string): string => {
  const newest = (where: string): string =>
    `(SELECT n.key FROM graphs n WHERE n.project_id=${row}.project_id AND n.branch=${row}.branch${where} ORDER BY n.created DESC LIMIT 1)`
  return `COALESCE(${newest(' AND n.app_id IS NULL')},${newest('')})`
}
