// Runs: docs/api.md section 4.

import type { Json, ParamSpec, ParamValue, Role } from '@edge.app/mason-types'

export type RunStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'unstable'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'interrupted'

/** A stage's status: a run's, or one only a stage has. */
export type RunStageStatus =
  | RunStatus
  | 'preparing'
  | 'awaiting_approval'
  | 'skipped'

export type RunTrigger =
  | 'push'
  | 'request'
  | 'schedule'
  | 'after'
  | 'deviceRegistered'
  | 'restart'

/** What `POST /api/v2/runs` takes. */
export interface RunRequest {
  /** A project slug, or an app ID the project owns. */
  project: string
  /** The project's default branch when absent; a branch rule must allow it. */
  branch?: string
  /** `build` when absent. */
  workflow?: string
  /** The workflow's parameters. */
  params?: Record<string, ParamValue>
  /** A 40-hex commit to pin instead of the branch head. */
  commit?: string
  /**
   * An app ID the project lists, which the Masonfile reads as `m.app`; the
   * Masonfile decides when absent. A master older than 2.10.0 ignores it.
   */
  appId?: string
}

/** `GET /api/v2/runs`'s query; every field is optional. */
export interface RunQuery {
  /** A project slug. */
  project?: string
  workflow?: string
  branch?: string
  status?: RunStatus
  /** 1 to 500, 50 when absent; a key's scopes filter the list after it. */
  limit?: number
}

/** A step of a run's stage. */
export interface RunStageStep {
  id: number
  attempt: number
  kind: string
  title: string
  status: string
  ms?: number
}

/** An approval stage's settings and, once decided, its decision. */
export interface RunApproval {
  roles: Role[]
  message?: string
  timeout?: number
  params: Record<string, ParamSpec>
  decision?: unknown
}

export interface RunStage {
  name: string
  kind: 'setup' | 'stage' | 'approval' | 'script'
  status: RunStageStatus
  /** The status as the dashboard writes it, as `running (disconnected)`. */
  display: string
  attempt: number
  /** The fingerprint of the node it ran on, and the node's name. */
  worker?: string
  workerName?: string
  started?: number
  finished?: number
  /** Why it waits, or why it ended as it did. */
  reason?: string
  /** The value the stage returned. */
  output?: Json
  /** A restart took its result from the run it restarts. */
  reused: boolean
  group?: string
  approval?: RunApproval
  steps: RunStageStep[]
}

/** A run's saved artifact. */
export interface RunArtifact {
  stage: string
  name: string
  kind: string
  size: number
  /** The file's SHA-256, in hex. */
  digest: string
  visibleTo?: string
  entry?: string
  created: number
}

/** A test summary one of the run's stages reported. */
export interface RunTests {
  stage: string
  attempt: number
  passed: number
  /** Failures plus errors. */
  failed: number
  skipped: number
  failures: Array<{ name: string; message: string }>
}

/** A run, as every run route answers it. */
export interface Run {
  id: string
  /** The project, or the app ID a v1 `POST /api/jobs` named it by. */
  app: string
  /** The app ID the run was requested for; absent when the Masonfile decides. */
  appId?: string
  /** The project's slug. */
  project: string
  workflow: string
  number: number
  branch: string
  status: RunStatus
  trigger: RunTrigger
  created: number
  started?: number
  finished?: number
  /** The commit it runs. */
  commit_sha?: string
  /** The commit the request pinned. */
  requested_commit?: string
  /** 1 for a push's run, else 0. */
  automatic: number
  exit_code?: number
  result?: unknown
  /** 1 once a cancel was asked for, else 0. */
  cancel: number
  quarantine: number
  client_ip?: string
  params: Record<string, unknown>
  /** Who requested it, as a label: `account:<id>`, `key <6 characters>`, … */
  actor: string
  /** Who requested it, as the pages name them. */
  requestedBy: string
  description?: string
  /** Why it ended. */
  reason?: string
  /** For a restart: the run it restarts, and the stage it starts from. */
  restartOf?: string
  restartFrom?: string
  stages: RunStage[]
  artifacts: RunArtifact[]
  tests: RunTests[]
}
