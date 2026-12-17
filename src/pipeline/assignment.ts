import type { Json, RunInfo, Tools } from '../../types/mason/index.js'
import type { GraphStage, SetupContext } from './graph.js'

/** What the master sends a worker for a setup run: no secrets, files or tokens beyond the run's own. */
export interface SetupAssignment {
  kind: 'setup'
  /** `<job>/@setup/<attempt>`. */
  key: string
  /** Authenticates this run's calls back to the master. */
  token: string
  job: string
  project: string
  repository: string
  repositories: string[]
  commit: string
  entrypoint?: string
  context: SetupContext
  /**
   * Which branches build which app IDs: setup evaluated again per branch.
   * Sent only on a default-branch run whose commit has no map yet, or a
   * workflow's first run.
   */
  probe?: SetupProbe
  /** Seconds. */
  timeout: number
}

/** The branches the project's rules allow, newest first (at most 500), and its app IDs. */
export interface SetupProbe {
  branches: string[]
  apps: string[]
}

/** What a probe found: the branches it evaluated, and per app ID those whose workflow builds it. */
export interface ProbeResult {
  checked: string[]
  allowed: Record<string, string[]>
}

/** What the master sends a worker for one stage attempt. */
export interface StageAssignment {
  kind: 'stage' | 'script'
  /** `<job>/<stage>/<attempt>`. */
  key: string
  token: string
  job: string
  stage: string
  attempt: number
  project: string
  repository: string
  repositories: string[]
  commit: string
  entrypoint?: string
  /** The export a pipeline stage calls. */
  function?: string
  run: RunInfo
  matrix: Record<string, string | number | boolean>
  checkout: GraphStage['checkout']
  workspace: GraphStage['workspace']
  /** Absolute directories this node allows as custom workspace paths. */
  workspaceRoots: string[]
  cache: GraphStage['cache']
  /** Non-secret environment. */
  env: Record<string, string>
  /** Declared secrets only (for a script stage: every project secret). */
  secrets: Record<string, string>
  /** Declared secret files only, by name, base64-encoded. */
  files: Record<string, string>
  /** A script stage's injected files (base64), written into the checkout for the build. */
  inject?: Array<{ destination: string; contents: string; env?: string }>
  platforms?: string[]
  buildNumbers: Record<string, string>
  outputs: Record<string, Json>
  /** Stashes of the run to deliver before the stage starts. */
  stashes: string[]
  /** Seconds. */
  timeout: number
  activityTimeout?: number
  continueOnError: boolean
  /** The stage's tools, already installed on this node: their `bin` paths go first on `PATH`. */
  tools?: Tools
  /** The Xcode the master chose for the stage's `xcode` range. */
  developerDir?: string
  /** Apple signing for a stage with an `apple` option: the identity and profiles it signs with. */
  apple?: StageSigning
  /** The stage's upload token and reservations, and how to reach the host. */
  uploads?: {
    token: string
    origin: string
    pin?: string
    reservations: Array<{
      id: string
      app: string
      platform: string
      buildNumber: string
      /** The run holds buildNumber to buildNumber+block−1; absent means 1. */
      block?: number
    }>
  }
}

/** What a signing stage receives from the master: never the App Store Connect key. */
export interface StageSigning {
  team: string
  distribution:
    | 'development'
    | 'adHoc'
    | 'appStore'
    | 'developerId'
    | 'macAppStore'
  platform: 'ios' | 'macos' | 'tvos'
  /** The app ID the stage signs, and every bundle ID it signs (the app and its extensions). */
  app: string
  bundleIds: string[]
  identity: {
    name: string
    sha1: string
    certificate: string
    privateKey: string
  }
  profiles: Array<{
    bundleId: string
    name: string
    uuid: string
    content: string
  }>
}

export type Assignment = SetupAssignment | StageAssignment

/** What a worker reports when a run ends. */
export interface RunReport {
  status:
    | 'succeeded'
    | 'unstable'
    | 'failed'
    | 'cancelled'
    | 'timed_out'
    | 'interrupted'
  value?: Json
  reason?: string
  description?: string
  exitCode?: number
  /** Set when the guardian could not prove the run's processes stopped. */
  quarantine?: string
  /** A setup run's copy of the repository's `.xcode-version`. */
  xcodeVersion?: string
  /** A setup run's reading of the repository's pin files, per tool a stage sets to `'project'`. */
  projectTools?: Record<
    string,
    { file: string; version?: string; problem?: string }
  >
  /** A setup run's branch probe, when it was sent one and its workflow builds some app ID. */
  probe?: ProbeResult
}

/** An assignment as the worker journals it: without secrets, files, injected contents or signing keys. */
export function redact(assignment: Assignment): Assignment {
  if (assignment.kind === 'setup') return assignment
  const { secrets, files, inject, apple, ...rest } = assignment
  return {
    ...rest,
    ...(apple == null
      ? {}
      : {
          apple: {
            ...apple,
            identity: { ...apple.identity, privateKey: '' },
            profiles: apple.profiles.map((profile) => ({
              ...profile,
              content: '',
            })),
          },
        }),
    secrets: Object.fromEntries(Object.keys(secrets).map((name) => [name, ''])),
    files: Object.fromEntries(Object.keys(files).map((name) => [name, ''])),
    ...(inject == null
      ? {}
      : { inject: inject.map((file) => ({ ...file, contents: '' })) }),
  }
}
